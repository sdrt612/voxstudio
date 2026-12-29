from __future__ import annotations

import base64
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    LOUDNESS_TARGETS,
    PluginCapability,
    QAReport,
    ReviewStatus,
    ScriptIR,
    TimelineJSON,
    TrackType,
)
from vox_media_worker import render_timeline

from ..models.tables import EpisodeRow, MediaAssetRow, RenderJobRow, ReviewAnnotationRow
from ..plugins.registry import PluginRegistryService
from ..services.canvas_compiler import strip_prompt_directive
from ..services.storage import StorageBackend


async def run_broadcast_qa_agent(
    session: AsyncSession,
    registry: PluginRegistryService,
    storage: StorageBackend,
    episode_id: str,
    *,
    asr_plugin_id: str | None = None,
    measure_loudness: bool = True,
    force_recheck_asr: bool = False,
    check_raw_mix: bool = False,
) -> dict[str, Any]:
    """Run holistic broadcast QA: timeline dialogue gate, ASR reverse-check, overlaps, fades, loudness & annotations."""
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise KeyError(f"Episode '{episode_id}' not found")

    # Build timeline scope maps FIRST so QA only credits lines actually present on the timeline
    tl: TimelineJSON | None = TimelineJSON.model_validate(ep.timeline_json) if ep.timeline_json else None
    timeline_dialogue_clips = 0
    timeline_line_ids: set[str] = set()
    timeline_asset_ids: set[str] = set()
    overlapping_bed_clips: list[dict[str, Any]] = []
    if tl is not None:
        for tr in tl.tracks:
            if tr.track_type in {TrackType.DIALOGUE_MAIN, TrackType.DIALOGUE_OVERLAP}:
                timeline_dialogue_clips += len(tr.clips)
                for cl in tr.clips:
                    if cl.linked_line_id:
                        timeline_line_ids.add(cl.linked_line_id)
                    if cl.media_asset_id:
                        timeline_asset_ids.add(cl.media_asset_id)
            elif tr.track_type in {TrackType.BGM, TrackType.ROOM_TONE} and len(tr.clips) > 1:
                ordered = sorted(tr.clips, key=lambda c: (c.start_ms, c.clip_id))
                for idx in range(len(ordered) - 1):
                    cur_end = int(ordered[idx].start_ms) + int(ordered[idx].duration_ms)
                    nxt_start = int(ordered[idx + 1].start_ms)
                    if nxt_start < cur_end - 500:
                        overlapping_bed_clips.append(
                            {
                                "track_type": tr.track_type.value,
                                "clip_a": ordered[idx].clip_id,
                                "clip_b": ordered[idx + 1].clip_id,
                                "overlap_ms": cur_end - nxt_start,
                            }
                        )

    asr_summary = {"checked": 0, "passed": 0, "warning": 0, "failed": 0, "scoped_to_timeline": tl is not None}
    asr_issues: list[dict[str, Any]] = []
    missing_ready_lines: list[dict[str, Any]] = []
    ir_changed = False

    if ep.script_ir_json:
        ir = ScriptIR.model_validate(ep.script_ir_json)
        for scene in ir.scenes:
            is_omni_scene = getattr(scene, "production_mode", "per_line") == "seed_audio_omni"
            for line in scene.lines:
                active_take = next(
                    (t for t in line.takes if t.take_id == line.active_take_id),
                    line.takes[-1] if line.takes else None,
                )
                if active_take is None:
                    continue
                on_timeline = (
                    tl is None
                    or line.line_id in timeline_line_ids
                    or active_take.media_asset_id in timeline_asset_ids
                )
                expected_clean = strip_prompt_directive(line.text)
                if is_omni_scene and active_take.emotion_tag == "omni_scene":
                    expected_clean = "\n".join(
                        strip_prompt_directive(ln.text) for ln in scene.lines if strip_prompt_directive(ln.text)
                    ) or expected_clean

                if not on_timeline:
                    if not (is_omni_scene and scene.lines and scene.lines[0].line_id != line.line_id):
                        missing_ready_lines.append(
                            {
                                "line_id": line.line_id,
                                "text": expected_clean[:40],
                                "reason": "已在剧本台生成音频，但尚未同步到当前多轨时间轴",
                            }
                        )
                    continue

                if line.qa_report is None or force_recheck_asr:
                    asset_row = await session.get(MediaAssetRow, active_take.media_asset_id)
                    if asset_row is not None:
                        wav_bytes = await storage.download_bytes(asset_row.master_s3_key)
                        _, asr_res = await registry.invoke(
                            session=session,
                            capability=PluginCapability.ASR_QA,
                            payload={
                                "expected_text": expected_clean,
                                "audio_b64": base64.b64encode(wav_bytes).decode("ascii"),
                            },
                            plugin_id=asr_plugin_id,
                            project_id=ep.project_id,
                        )
                        line.qa_report = QAReport.model_validate(asr_res["qa_report"])
                        ir_changed = True

                if line.qa_report is not None:
                    asr_summary["checked"] += 1
                    st = line.qa_report.status
                    if st == "pass":
                        asr_summary["passed"] += 1
                    elif st == "warning":
                        asr_summary["warning"] += 1
                        asr_issues.append(
                            {
                                "line_id": line.line_id,
                                "status": st,
                                "cer": line.qa_report.cer,
                                "text": expected_clean,
                                "transcript": line.qa_report.transcript,
                            }
                        )
                    else:
                        asr_summary["failed"] += 1
                        asr_issues.append(
                            {
                                "line_id": line.line_id,
                                "status": st,
                                "cer": line.qa_report.cer,
                                "text": expected_clean,
                                "transcript": line.qa_report.transcript,
                            }
                        )
        if ir_changed:
            ep.script_ir_json = dict(ir.model_dump(mode="json"))
            ep.updated_at = datetime.now(UTC)
            session.add(ep)
            await session.commit()

    splice_warnings: list[dict[str, Any]] = []
    structural_issues: list[dict[str, Any]] = []
    has_room_tone = False
    loudness_result: dict[str, Any] | None = None
    recommendations: list[str] = []

    if tl is not None:
        if timeline_dialogue_clips == 0:
            structural_issues.append(
                {
                    "code": "empty_dialogue_track",
                    "severity": "fail",
                    "message": "多轨时间轴上没有任何对白片段，禁止通过广电成片质检！请先在剧本台或画布同步对白入轨。",
                }
            )
            recommendations.append("当前时间轴没有对白片段（可能仅为配乐空壳），请先同步已配音对白再重新渲染与质检。")

        if missing_ready_lines:
            structural_issues.append(
                {
                    "code": "missing_ready_lines",
                    "severity": "warning",
                    "message": f"剧本台有 {len(missing_ready_lines)} 句已就绪音频尚未同步入轨。",
                }
            )
            recommendations.append(f"剧本台有 {len(missing_ready_lines)} 句已生成音频未出现在时间轴上，请执行“一键同步入轨”。")

        if overlapping_bed_clips:
            structural_issues.append(
                {
                    "code": "overlapping_bed_clips",
                    "severity": "warning",
                    "message": f"检测到 {len(overlapping_bed_clips)} 处 BGM/环境底噪重叠叠播，可能产生串音或轰鸣。",
                }
            )
            recommendations.append("检测到多条配乐或底噪在同一时间重叠，请在时间轴中去重或错开排布。")

        asset_keys: dict[str, str] = {}
        for track in tl.tracks:
            if track.track_type == TrackType.ROOM_TONE and track.clips:
                has_room_tone = True
            for clip in track.clips:
                if clip.fade_in_ms < 5 or clip.fade_out_ms < 5:
                    splice_warnings.append(
                        {
                            "track_id": track.track_id,
                            "clip_id": clip.clip_id,
                            "fade_in_ms": clip.fade_in_ms,
                            "fade_out_ms": clip.fade_out_ms,
                            "message": "微淡入/淡出小于 5ms，可能出现拼接爆音（Pop/Click）。",
                        }
                    )
                if clip.media_asset_id not in asset_keys:
                    arow = await session.get(MediaAssetRow, clip.media_asset_id)
                    if arow is not None:
                        asset_keys[clip.media_asset_id] = arow.master_s3_key

        if not has_room_tone:
            recommendations.append("建议添加 Room Tone 环境底噪轨以保证广播剧声场连贯。")

        if measure_loudness and asset_keys:
            target = LOUDNESS_TARGETS[tl.loudness_preset]

            # Prefer already-rendered master asset when not checking raw mix
            latest_master: MediaAssetRow | None = None
            if not check_raw_mix:
                rj = (
                    await session.execute(
                        select(RenderJobRow)
                        .where(RenderJobRow.episode_id == episode_id)
                        .where(RenderJobRow.status == "succeeded")
                        .order_by(RenderJobRow.created_at.desc())
                        .limit(1)
                    )
                ).scalars().first()
                if rj and rj.output_media_asset_id:
                    cand = await session.get(MediaAssetRow, rj.output_media_asset_id)
                    if cand is not None and cand.lufs is not None and cand.true_peak_dbtp is not None:
                        latest_master = cand

            if latest_master is not None:
                measured_lufs = float(latest_master.lufs or 0.0)
                measured_tp = float(latest_master.true_peak_dbtp or 0.0)
                lufs_ok = abs(measured_lufs - target["lufs"]) <= 1.0
                tp_ok = measured_tp <= target["true_peak_dbtp"] + 0.1
                loudness_result = {
                    "preset": tl.loudness_preset.value,
                    "source": "latest_master",
                    "master_asset_id": latest_master.media_asset_id,
                    "target_lufs": target["lufs"],
                    "target_true_peak_dbtp": target["true_peak_dbtp"],
                    "measured_lufs": measured_lufs,
                    "measured_true_peak_dbtp": measured_tp,
                    "passed": lufs_ok and tp_ok,
                }
            else:
                async def _loader(aid: str) -> bytes:
                    return await storage.download_bytes(asset_keys[aid])

                if check_raw_mix:
                    _, raw_report = await render_timeline(tl, _loader, skip_loudness_norm=True)
                    measured_lufs = raw_report.integrated_lufs
                    measured_tp = raw_report.true_peak_dbtp
                    source = "raw_mix"
                else:
                    _, raw_report = await render_timeline(tl, _loader, skip_loudness_norm=True)
                    _, norm_report = await render_timeline(tl, _loader, skip_loudness_norm=False)
                    measured_lufs = norm_report.integrated_lufs
                    measured_tp = norm_report.true_peak_dbtp
                    source = "simulated_master"

                lufs_ok = abs(measured_lufs - target["lufs"]) <= 1.0
                tp_ok = measured_tp <= target["true_peak_dbtp"] + 0.1
                loudness_result = {
                    "preset": tl.loudness_preset.value,
                    "source": source,
                    "target_lufs": target["lufs"],
                    "target_true_peak_dbtp": target["true_peak_dbtp"],
                    "measured_lufs": measured_lufs,
                    "measured_true_peak_dbtp": measured_tp,
                    "raw_mix_lufs": raw_report.integrated_lufs,
                    "raw_mix_true_peak_dbtp": raw_report.true_peak_dbtp,
                    "passed": lufs_ok and tp_ok,
                }

            if not loudness_result["passed"]:
                recommendations.append("成片或原始混音的响度/真峰值未达标，请调整增益或重新执行广播响度标准化渲染。")

    open_rows = (
        await session.execute(
            select(ReviewAnnotationRow.comment)
            .where(ReviewAnnotationRow.episode_id == episode_id)
            .where(ReviewAnnotationRow.status == ReviewStatus.OPEN.value)
        )
    ).scalars().all()
    open_annotations = len(open_rows)
    reviewer_open_count = sum(
        1 for c in open_rows if not str(c or "").strip().startswith("AI导演提示")
    )

    score = 100
    if tl is not None and timeline_dialogue_clips == 0:
        score = min(score, 30)
    score -= asr_summary["warning"] * 8
    score -= asr_summary["failed"] * 20
    score -= len(splice_warnings) * 5
    score -= min(15, len(missing_ready_lines) * 5)
    score -= min(15, len(overlapping_bed_clips) * 5)
    # Cap annotation penalty so director sticky reminders do not tank broadcast loudness/ASR QA to 0
    score -= min(25, reviewer_open_count * 10)
    if not has_room_tone:
        score -= 5
    if loudness_result is not None and not loudness_result["passed"]:
        score -= 20
    score = max(0, min(100, score))

    has_dialogue_fail = tl is not None and timeline_dialogue_clips == 0
    if has_dialogue_fail or asr_summary["failed"] > 0 or (loudness_result is not None and not loudness_result["passed"]):
        overall_status = "fail"
    elif (
        asr_summary["warning"] > 0
        or splice_warnings
        or missing_ready_lines
        or overlapping_bed_clips
        or reviewer_open_count > 0
        or not has_room_tone
    ):
        overall_status = "warning"
    else:
        overall_status = "pass"

    if open_annotations > 0:
        recommendations.append(f"尚有 {open_annotations} 条未解决的三审三校批注，请在定稿前关闭。")
    if asr_issues:
        recommendations.append("检测到台词错漏字风险，请在剧本台重新合成标红句子。")

    return {
        "episode_id": episode_id,
        "overall_status": overall_status,
        "score": score,
        "dialogue_clip_count": timeline_dialogue_clips,
        "missing_ready_lines": missing_ready_lines,
        "overlapping_bed_clips": overlapping_bed_clips,
        "structural_issues": structural_issues,
        "asr_summary": asr_summary,
        "asr_issues": asr_issues,
        "splice_warnings": splice_warnings,
        "has_room_tone": has_room_tone,
        "loudness": loudness_result,
        "open_annotations": open_annotations,
        "recommendations": recommendations,
    }
