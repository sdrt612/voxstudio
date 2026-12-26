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

from ..models.tables import EpisodeRow, MediaAssetRow, ReviewAnnotationRow
from ..plugins.registry import PluginRegistryService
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
) -> dict[str, Any]:
    """Run holistic broadcast QA: ASR reverse-check sweep, splice fade check, loudness check & open annotations."""
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise KeyError(f"Episode '{episode_id}' not found")

    asr_summary = {"checked": 0, "passed": 0, "warning": 0, "failed": 0}
    asr_issues: list[dict[str, Any]] = []
    ir_changed = False

    if ep.script_ir_json:
        ir = ScriptIR.model_validate(ep.script_ir_json)
        for scene in ir.scenes:
            for line in scene.lines:
                active_take = next(
                    (t for t in line.takes if t.take_id == line.active_take_id),
                    line.takes[-1] if line.takes else None,
                )
                if active_take is None:
                    continue
                if line.qa_report is None or force_recheck_asr:
                    asset_row = await session.get(MediaAssetRow, active_take.media_asset_id)
                    if asset_row is not None:
                        wav_bytes = await storage.download_bytes(asset_row.master_s3_key)
                        _, asr_res = await registry.invoke(
                            session=session,
                            capability=PluginCapability.ASR_QA,
                            payload={
                                "expected_text": line.text,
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
                                "text": line.text,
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
                                "text": line.text,
                                "transcript": line.qa_report.transcript,
                            }
                        )
        if ir_changed:
            ep.script_ir_json = dict(ir.model_dump(mode="json"))
            ep.updated_at = datetime.now(UTC)
            session.add(ep)
            await session.commit()

    splice_warnings: list[dict[str, Any]] = []
    has_room_tone = False
    loudness_result: dict[str, Any] | None = None
    recommendations: list[str] = []

    if ep.timeline_json:
        tl = TimelineJSON.model_validate(ep.timeline_json)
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
            async def _loader(aid: str) -> bytes:
                return await storage.download_bytes(asset_keys[aid])

            _, report = await render_timeline(tl, _loader)
            target = LOUDNESS_TARGETS[tl.loudness_preset]
            lufs_ok = abs(report.integrated_lufs - target["lufs"]) <= 1.0
            tp_ok = report.true_peak_dbtp <= target["true_peak_dbtp"] + 0.1
            loudness_result = {
                "preset": tl.loudness_preset.value,
                "target_lufs": target["lufs"],
                "target_true_peak_dbtp": target["true_peak_dbtp"],
                "measured_lufs": report.integrated_lufs,
                "measured_true_peak_dbtp": report.true_peak_dbtp,
                "passed": lufs_ok and tp_ok,
            }
            if not (lufs_ok and tp_ok):
                recommendations.append("成片响度或真峰值未达标，请重新执行广播响度标准化渲染。")

    open_stmt = (
        select(func.count())
        .select_from(ReviewAnnotationRow)
        .where(ReviewAnnotationRow.episode_id == episode_id)
        .where(ReviewAnnotationRow.status == ReviewStatus.OPEN.value)
    )
    open_annotations = int((await session.execute(open_stmt)).scalar_one())

    score = 100
    score -= asr_summary["warning"] * 8
    score -= asr_summary["failed"] * 20
    score -= len(splice_warnings) * 5
    score -= open_annotations * 10
    if not has_room_tone:
        score -= 5
    if loudness_result is not None and not loudness_result["passed"]:
        score -= 20
    score = max(0, min(100, score))

    if asr_summary["failed"] > 0 or (loudness_result is not None and not loudness_result["passed"]):
        overall_status = "fail"
    elif asr_summary["warning"] > 0 or splice_warnings or open_annotations > 0 or not has_room_tone:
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
        "asr_summary": asr_summary,
        "asr_issues": asr_issues,
        "splice_warnings": splice_warnings,
        "has_room_tone": has_room_tone,
        "loudness": loudness_result,
        "open_annotations": open_annotations,
        "recommendations": recommendations,
    }
