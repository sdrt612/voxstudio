"""One-click Broadcast & Podcast Compliance Delivery Package + Smart Clock-Fit Assistant."""
from __future__ import annotations

import html
import io
import json
import shutil
import subprocess
import tempfile
import zipfile
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import math

import numpy as np
import pyloudnorm as pyln
from vox_contracts import AudioClip, ReviewAnnotation, ScriptIR, TimelineJSON, TrackType
from vox_media_worker import (
    measure_loudness_and_true_peak,
    read_wav_float32,
    write_wav_pcm24,
)


def _fmt_srt_ts(ms: int) -> str:
    safe = max(0, int(ms))
    h = safe // 3_600_000
    m = (safe % 3_600_000) // 60_000
    s = (safe % 60_000) // 1000
    rem = safe % 1000
    return f"{h:02d}:{m:02d}:{s:02d},{rem:03d}"


def _fmt_lrc_ts(ms: int) -> str:
    safe = max(0, int(ms))
    m = safe // 60_000
    s = (safe % 60_000) // 1000
    cs = (safe % 1000) // 10
    return f"{m:02d}:{s:02d}.{cs:02d}"


def _fmt_mmss(ms: int) -> str:
    safe = max(0, int(round(ms / 1000.0)))
    return f"{safe // 60:02d}:{safe % 60:02d}"


def _timeline_duration_ms(timeline: TimelineJSON) -> int:
    end = 0
    for tr in timeline.tracks:
        for cl in tr.clips:
            end = max(end, int(cl.start_ms) + int(cl.duration_ms))
    return end


def generate_srt_and_lrc(
    timeline: TimelineJSON,
    script_ir: ScriptIR | None,
) -> tuple[str, str]:
    """Generate synchronized .srt and .lrc subtitle files from dialogue tracks + ScriptIR."""
    char_names: dict[str, str] = {}
    line_to_scene: dict[str, Any] = {}
    line_map: dict[str, Any] = {}
    if script_ir is not None:
        for ch in script_ir.characters:
            char_names[ch.character_id] = ch.name
        for sc in script_ir.scenes:
            for ln in sc.lines:
                line_map[ln.line_id] = ln
                line_to_scene[ln.line_id] = sc

    dialogue_clips: list[AudioClip] = []
    for tr in timeline.tracks:
        if tr.track_type in {TrackType.DIALOGUE_MAIN, TrackType.DIALOGUE_OVERLAP}:
            dialogue_clips.extend(tr.clips)
    dialogue_clips.sort(key=lambda c: (c.start_ms, c.clip_id))

    entries: list[tuple[int, int, str, str]] = []
    for cl in dialogue_clips:
        start_ms = int(cl.start_ms)
        end_ms = start_ms + max(200, int(cl.duration_ms))
        ln = line_map.get(cl.linked_line_id) if cl.linked_line_id else None
        sc = line_to_scene.get(cl.linked_line_id) if cl.linked_line_id else None

        # If clip represents an entire multi-line omni scene, distribute timing proportionally by character count
        if (
            sc is not None
            and sc.production_mode == "seed_audio_omni"
            and len(sc.lines) > 1
            and sc.lines[0].line_id == cl.linked_line_id
        ):
            weights = [max(4, len((x.text or "").strip())) for x in sc.lines]
            total_w = sum(weights) or 1
            cursor = start_ms
            span = end_ms - start_ms
            for idx, x in enumerate(sc.lines):
                part_dur = (
                    max(400, int(round(span * weights[idx] / total_w)))
                    if idx < len(sc.lines) - 1
                    else max(200, end_ms - cursor)
                )
                speaker = char_names.get(x.character_id, "")
                text = (x.text or "").strip() or (cl.display_label or "")
                entries.append((cursor, min(end_ms, cursor + part_dur), speaker, text))
                cursor += part_dur
        elif ln is not None:
            speaker = char_names.get(ln.character_id, "")
            text = (ln.text or "").strip() or (cl.display_label or "（音频片段）")
            entries.append((start_ms, end_ms, speaker, text))
        else:
            label = (cl.display_label or "（实录/对白）").strip()
            entries.append((start_ms, end_ms, "", label))

    srt_blocks: list[str] = []
    lrc_lines: list[str] = ["[ti:VoxStudio Export]", "[by:VoxStudio]"]
    for idx, (st, ed, sp, txt) in enumerate(entries, start=1):
        full = f"{sp}：{txt}" if sp else txt
        srt_blocks.append(f"{idx}\n{_fmt_srt_ts(st)} --> {_fmt_srt_ts(ed)}\n{full}\n")
        lrc_lines.append(f"[{_fmt_lrc_ts(st)}] {full}")

    return "\n".join(srt_blocks).strip() + "\n", "\n".join(lrc_lines).strip() + "\n"


def extract_chapters_ffmetadata(
    timeline: TimelineJSON,
    script_ir: ScriptIR | None,
    episode_title: str,
    project_title: str,
) -> tuple[str, list[dict[str, Any]]]:
    """Build FFMETADATA1 chapter markers mapped from ScriptIR scenes/rundown segments to TimelineJSON."""
    total_ms = max(1000, _timeline_duration_ms(timeline))
    line_to_scene_id: dict[str, str] = {}
    scene_titles: dict[str, str] = {}
    scene_order: list[str] = []
    if script_ir is not None:
        for sc in script_ir.scenes:
            scene_order.append(sc.scene_id)
            scene_titles[sc.scene_id] = sc.title or sc.scene_id
            for ln in sc.lines:
                line_to_scene_id[ln.line_id] = sc.scene_id

    spans: dict[str, list[int]] = {}
    for tr in timeline.tracks:
        for cl in tr.clips:
            sid: str | None = None
            if cl.linked_line_id and cl.linked_line_id in line_to_scene_id:
                sid = line_to_scene_id[cl.linked_line_id]
            elif cl.source_node_id and cl.source_node_id.startswith("node-slot-"):
                cand = cl.source_node_id[len("node-slot-") :]
                if cand in scene_titles:
                    sid = cand
            if sid:
                st = int(cl.start_ms)
                ed = st + int(cl.duration_ms)
                if sid not in spans:
                    spans[sid] = [st, ed]
                else:
                    spans[sid][0] = min(spans[sid][0], st)
                    spans[sid][1] = max(spans[sid][1], ed)

    chapters: list[dict[str, Any]] = []
    for sid in scene_order:
        if sid in spans:
            chapters.append(
                {
                    "title": scene_titles[sid],
                    "start_ms": max(0, spans[sid][0]),
                    "end_ms": min(total_ms, max(spans[sid][0] + 500, spans[sid][1])),
                }
            )

    if not chapters:
        chapters.append({"title": episode_title or "Full Episode", "start_ms": 0, "end_ms": total_ms})

    # Ensure monotonic non-overlapping chapter boundaries
    chapters.sort(key=lambda c: c["start_ms"])
    for idx in range(len(chapters) - 1):
        chapters[idx]["end_ms"] = max(chapters[idx]["start_ms"] + 100, chapters[idx + 1]["start_ms"])
    chapters[-1]["end_ms"] = max(chapters[-1]["start_ms"] + 100, total_ms)

    def _esc(val: str) -> str:
        return val.replace("\\", "\\\\").replace("=", "\\=").replace(";", "\\;").replace("#", "\\#").replace("\n", " ")

    meta_lines = [
        ";FFMETADATA1",
        f"title={_esc(episode_title)}",
        f"album={_esc(project_title)}",
        "artist=VoxStudio",
        "",
    ]
    for ch in chapters:
        meta_lines.extend(
            [
                "[CHAPTER]",
                "TIMEBASE=1/1000",
                f"START={int(ch['start_ms'])}",
                f"END={int(ch['end_ms'])}",
                f"title={_esc(str(ch['title']))}",
                "",
            ]
        )
    return "\n".join(meta_lines), chapters


def _normalize_to_target(
    audio: np.ndarray,
    sr: int,
    target_lufs: float = -16.0,
    max_tp_dbtp: float = -1.5,
) -> tuple[np.ndarray, float, float]:
    arr = np.array(audio, dtype=np.float32, copy=True)
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.shape[0] == 0 or float(np.max(np.abs(arr))) <= 1e-7:
        return arr, -70.0, -70.0
    cur_lufs, _ = measure_loudness_and_true_peak(arr, sr)
    if math.isfinite(cur_lufs) and cur_lufs > -60.0:
        gain_db = target_lufs - cur_lufs
        arr *= float(math.pow(10.0, gain_db / 20.0))
    # Enforce hard true-peak safety ceiling before AAC encoding
    ceil_lin = float(math.pow(10.0, (max_tp_dbtp - 0.1) / 20.0))
    peak = float(np.max(np.abs(arr)))
    if peak > ceil_lin and peak > 1e-9:
        arr *= ceil_lin / peak
    final_lufs, final_tp = measure_loudness_and_true_peak(arr, sr)
    return arr, float(final_lufs), float(final_tp)


def transcode_podcast_m4a_16lufs(
    master_wav: bytes,
    cover_bytes: bytes | None,
    ffmetadata_text: str,
) -> tuple[bytes, dict[str, float]]:
    """Normalize master WAV to -16 LUFS / -1.5 dBTP and encode AAC M4A with chapters + optional cover art."""
    audio, sr = read_wav_float32(master_wav)
    norm_audio, measured_lufs, measured_tp = _normalize_to_target(
        audio,
        sr,
        target_lufs=-16.0,
        max_tp_dbtp=-1.5,
    )
    norm_wav = write_wav_pcm24(norm_audio, sr)

    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise RuntimeError("ffmpeg binary not found in environment")

    with tempfile.TemporaryDirectory(prefix="vox_delivery_") as tmpdir:
        tmp = Path(tmpdir)
        in_wav = tmp / "podcast_16lufs.wav"
        meta_path = tmp / "chapters.txt"
        out_m4a = tmp / "podcast.m4a"
        in_wav.write_bytes(norm_wav)
        meta_path.write_text(ffmetadata_text, encoding="utf-8")

        cmd = [ffmpeg_bin, "-y", "-i", str(in_wav), "-i", str(meta_path)]
        has_cover = bool(cover_bytes)
        if has_cover:
            cov_path = tmp / "cover.img"
            cov_path.write_bytes(cover_bytes or b"")
            cmd.extend(["-i", str(cov_path)])

        cmd.extend(["-map", "0:a:0"])
        if has_cover:
            cmd.extend(["-map", "2:v:0", "-c:v", "mjpeg", "-disposition:v:0", "attached_pic"])
        cmd.extend(
            [
                "-map_metadata",
                "1",
                "-map_chapters",
                "1",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-ar",
                "48000",
                "-movflags",
                "+faststart",
                str(out_m4a),
            ]
        )

        proc = subprocess.run(cmd, capture_output=True, text=True, check=False, timeout=180)
        if proc.returncode != 0 or not out_m4a.exists():
            # Retry without cover in case uploaded image format fails mjpeg re-encode
            if has_cover:
                return transcode_podcast_m4a_16lufs(master_wav, None, ffmetadata_text)
            raise RuntimeError(f"ffmpeg podcast transcode failed: {proc.stderr[-400:]}")
        return out_m4a.read_bytes(), {
            "podcast_lufs": round(float(measured_lufs), 2),
            "podcast_true_peak_dbtp": round(float(measured_tp), 2),
        }


def _pdf_escape(text: str) -> str:
    safe_ascii = text.encode("ascii", errors="replace").decode("ascii")
    return safe_ascii.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _build_minimal_pdf(lines: list[str]) -> bytes:
    """Pure-Python zero-dependency valid PDF 1.4 generator with accurate xref offsets."""
    y = 780
    content_cmds = ["BT", "/F1 11 Tf"]
    for idx, line in enumerate(lines[:52]):
        font_sz = 15 if idx == 0 else 10
        content_cmds.append(f"/F1 {font_sz} Tf")
        content_cmds.append(f"1 0 0 1 48 {y} Tm ({_pdf_escape(line)}) Tj")
        y -= 18 if idx == 0 else 13
        if y < 48:
            break
    content_cmds.append("ET")
    stream_bytes = "\n".join(content_cmds).encode("latin-1", errors="replace")

    objs: list[bytes] = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
        f"4 0 obj\n<< /Length {len(stream_bytes)} >>\nstream\n".encode("ascii")
        + stream_bytes
        + b"\nendstream\nendobj\n",
        b"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ]

    buf = io.BytesIO()
    buf.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for obj in objs:
        offsets.append(buf.tell())
        buf.write(obj)
    xref_pos = buf.tell()
    buf.write(f"xref\n0 {len(objs) + 1}\n".encode("ascii"))
    buf.write(b"0000000000 65535 f \n")
    for off in offsets[1:]:
        buf.write(f"{off:010d} 00000 n \n".encode("ascii"))
    buf.write(
        f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii")
    )
    return buf.getvalue()


def build_qa_signoff_pdf_and_html(
    *,
    project_title: str,
    episode_title: str,
    review_stage: str,
    duration_ms: int,
    master_lufs: float,
    master_tp: float,
    podcast_lufs: float,
    podcast_tp: float,
    chapters: list[dict[str, Any]],
    annotations: list[ReviewAnnotation],
) -> tuple[bytes, str]:
    now_str = datetime.now(UTC).strftime("%Y-%m-%d %H:%M UTC")
    open_cnt = sum(1 for a in annotations if a.status == "open")
    res_cnt = sum(1 for a in annotations if a.status == "resolved")
    bc_pass = master_tp <= -1.5 and abs(master_lufs - (-23.0)) <= 2.0

    pdf_lines = [
        "VoxStudio Broadcast QA & 3-Stage Sign-Off Report",
        f"Generated: {now_str}",
        "------------------------------------------------------------------",
        f"Project ID / Title: {project_title}",
        f"Episode Title: {episode_title}",
        f"Review Stage: {review_stage}",
        f"Total Duration: {_fmt_mmss(duration_ms)} ({duration_ms} ms)",
        "------------------------------------------------------------------",
        f"Broadcast Master (WAV 48k/24b): {master_lufs:.2f} LUFS | True Peak: {master_tp:.2f} dBTP | Status: {'PASS' if bc_pass else 'CHECK'}",
        f"Podcast Master (AAC M4A 192k):  {podcast_lufs:.2f} LUFS | True Peak: {podcast_tp:.2f} dBTP | Target: -16.0 LUFS",
        f"3-Stage Review Annotations: {len(annotations)} total ({open_cnt} open, {res_cnt} resolved)",
        "------------------------------------------------------------------",
        "Chapters:",
    ]
    for idx, ch in enumerate(chapters[:15], start=1):
        pdf_lines.append(f"  {idx:02d}. {_fmt_mmss(int(ch['start_ms']))} - {_fmt_mmss(int(ch['end_ms']))}  {ch['title']}")
    pdf_lines.extend(
        [
            "------------------------------------------------------------------",
            "Sign-Off Signatures:",
            "  Stage 1 Review (Initial): _____________________   Date: __________",
            "  Stage 2 Review (Second):  _____________________   Date: __________",
            "  Stage 3 Review (Final):   _____________________   Date: __________",
            "",
            "Note: Full Chinese annotations table is included in 06_qa_signoff_report.html",
        ]
    )
    pdf_bytes = _build_minimal_pdf(pdf_lines)

    ch_rows = "".join(
        f"<tr><td>{i}</td><td>{_fmt_mmss(int(c['start_ms']))} - {_fmt_mmss(int(c['end_ms']))}</td><td>{html.escape(str(c['title']))}</td></tr>"
        for i, c in enumerate(chapters, start=1)
    )
    ann_rows = "".join(
        f"<tr><td>{_fmt_mmss(a.timestamp_ms)}</td><td>{html.escape(a.stage)}</td><td>{html.escape(a.status)}</td><td>{html.escape(a.reviewer_name or a.reviewer_id)}</td><td>{html.escape(a.comment)}</td></tr>"
        for a in annotations
    ) or "<tr><td colspan='5'>暂无批注记录</td></tr>"

    html_doc = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>三审三校签字质检报告 - {html.escape(project_title)} / {html.escape(episode_title)}</title>
<style>
  body {{ font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; color: #18181b; max-width: 900px; margin: 32px auto; padding: 0 24px; line-height: 1.6; }}
  h1 {{ font-size: 22px; border-bottom: 2px solid #0ea5e9; padding-bottom: 8px; }}
  h2 {{ font-size: 16px; margin-top: 24px; }}
  .grid {{ display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; background: #f4f4f5; padding: 14px; border-radius: 8px; font-size: 13px; }}
  table {{ width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 12px; }}
  th, td {{ border: 1px solid #d4d4d8; padding: 6px 8px; text-align: left; }}
  th {{ background: #e4e4e7; }}
  .pass {{ color: #059669; font-weight: 700; }}
  .warn {{ color: #d97706; font-weight: 700; }}
  .sigs {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin-top: 24px; }}
  .sig-box {{ border: 1px solid #a1a1aa; border-radius: 6px; padding: 12px; height: 76px; font-size: 12px; }}
</style>
</head>
<body>
<h1>VoxStudio 广电三审三校签字质检报告</h1>
<div class="grid">
  <div><strong>作品名称：</strong>{html.escape(project_title)}</div>
  <div><strong>剧集/期数：</strong>{html.escape(episode_title)}</div>
  <div><strong>当前审核阶段：</strong>{html.escape(review_stage)}</div>
  <div><strong>成片时长：</strong>{_fmt_mmss(duration_ms)}</div>
  <div><strong>广电母带 WAV (48kHz/24bit)：</strong>{master_lufs:.2f} LUFS / {master_tp:.2f} dBTP <span class="{'pass' if bc_pass else 'warn'}">{'合规' if bc_pass else '需复核'}</span></div>
  <div><strong>播客分发 M4A (-16 LUFS 目标)：</strong>{podcast_lufs:.2f} LUFS / {podcast_tp:.2f} dBTP</div>
  <div><strong>生成时间：</strong>{now_str}</div>
  <div><strong>批注汇总：</strong>共 {len(annotations)} 条（待处理 {open_cnt} / 已闭环 {res_cnt}）</div>
</div>
<h2>章节标记（Chapters）</h2>
<table><thead><tr><th>#</th><th>时间区间</th><th>章节标题</th></tr></thead><tbody>{ch_rows}</tbody></table>
<h2>三审三校打点批注</h2>
<table><thead><tr><th>时间点</th><th>阶段</th><th>状态</th><th>审片人</th><th>批注内容</th></tr></thead><tbody>{ann_rows}</tbody></table>
<h2>三级审核签字栏</h2>
<div class="sigs">
  <div class="sig-box"><strong>一审（初审）签字：</strong><br/><br/>日期：____-__-__</div>
  <div class="sig-box"><strong>二审（复审）签字：</strong><br/><br/>日期：____-__-__</div>
  <div class="sig-box"><strong>三审（终审）签字：</strong><br/><br/>日期：____-__-__</div>
</div>
</body></html>"""
    return pdf_bytes, html_doc


def build_delivery_package_zip(
    *,
    master_wav: bytes,
    timeline: TimelineJSON,
    script_ir: ScriptIR | None,
    project_title: str,
    episode_title: str,
    review_stage: str,
    cover_bytes: bytes | None,
    annotations: list[ReviewAnnotation],
) -> tuple[bytes, dict[str, Any]]:
    """Assemble full broadcast + podcast compliance delivery ZIP."""
    audio, sr = read_wav_float32(master_wav)
    measured_lufs, measured_tp = measure_loudness_and_true_peak(audio, sr)
    duration_ms = int(round(audio.shape[0] * 1000.0 / max(1, sr)))

    srt_text, lrc_text = generate_srt_and_lrc(timeline, script_ir)
    ffmeta_text, chapters = extract_chapters_ffmetadata(timeline, script_ir, episode_title, project_title)
    m4a_bytes, podcast_metrics = transcode_podcast_m4a_16lufs(master_wav, cover_bytes, ffmeta_text)
    pdf_bytes, html_report = build_qa_signoff_pdf_and_html(
        project_title=project_title,
        episode_title=episode_title,
        review_stage=review_stage,
        duration_ms=duration_ms,
        master_lufs=measured_lufs,
        master_tp=measured_tp,
        podcast_lufs=podcast_metrics["podcast_lufs"],
        podcast_tp=podcast_metrics["podcast_true_peak_dbtp"],
        chapters=chapters,
        annotations=annotations,
    )

    manifest: dict[str, Any] = {
        "project_title": project_title,
        "episode_title": episode_title,
        "review_stage": review_stage,
        "duration_ms": duration_ms,
        "broadcast_master": {
            "file": "01_broadcast_master_48k24b_23lufs.wav",
            "lufs": round(float(measured_lufs), 2),
            "true_peak_dbtp": round(float(measured_tp), 2),
            "target_preset": timeline.loudness_preset.value,
        },
        "podcast_distribution": {
            "file": "02_podcast_distribution_16lufs.m4a",
            "lufs": podcast_metrics["podcast_lufs"],
            "true_peak_dbtp": podcast_metrics["podcast_true_peak_dbtp"],
            "cover_embedded": bool(cover_bytes),
            "chapters_count": len(chapters),
        },
        "subtitles": {
            "srt": "03_subtitles.srt",
            "lrc": "04_lyrics.lrc",
        },
        "qa_report": {
            "pdf": "05_qa_signoff_report.pdf",
            "html": "06_qa_signoff_report.html",
            "annotations_total": len(annotations),
        },
        "chapters": chapters,
        "generated_at": datetime.now(UTC).isoformat(),
    }

    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("01_broadcast_master_48k24b_23lufs.wav", master_wav)
        zf.writestr("02_podcast_distribution_16lufs.m4a", m4a_bytes)
        zf.writestr("03_subtitles.srt", srt_text.encode("utf-8"))
        zf.writestr("04_lyrics.lrc", lrc_text.encode("utf-8"))
        zf.writestr("05_qa_signoff_report.pdf", pdf_bytes)
        zf.writestr("06_qa_signoff_report.html", html_report.encode("utf-8"))
        zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))

    return zbuf.getvalue(), manifest


def compute_clock_fit_plan(timeline: TimelineJSON, target_duration_s: float) -> dict[str, Any]:
    """Analyze timeline duration vs broadcast target clock and propose non-destructive adjustment strategies."""
    actual_ms = _timeline_duration_ms(timeline)
    target_ms = max(1000, int(round(target_duration_s * 1000)))
    delta_ms = actual_ms - target_ms  # >0 means overtime

    main_track = next((t for t in timeline.tracks if t.track_type == TrackType.DIALOGUE_MAIN), None)
    main_clips = sorted(main_track.clips, key=lambda c: c.start_ms) if main_track else []
    dialogue_speech_ms = sum(int(c.duration_ms) for c in main_clips)
    gaps: list[int] = []
    for idx in range(len(main_clips) - 1):
        g = int(main_clips[idx + 1].start_ms) - (int(main_clips[idx].start_ms) + int(main_clips[idx].duration_ms))
        if g > 0:
            gaps.append(g)
    total_gap_ms = sum(gaps)

    # Strategy 1: Adjust inter-clip gaps within [120, 900] ms
    min_gaps = len(gaps) * 120
    max_gaps = len(gaps) * 900
    desired_total_gap = max(min_gaps, min(max_gaps, total_gap_ms - delta_ms)) if gaps else total_gap_ms
    gap_shift_ms = total_gap_ms - desired_total_gap

    # Strategy 2: Uniform rate stretch on dialogue clips (clamped [0.92, 1.08])
    if dialogue_speech_ms > 0:
        needed_speech = max(1000, dialogue_speech_ms - delta_ms)
        ideal_rate = dialogue_speech_ms / needed_speech
        clamped_rate = max(0.92, min(1.08, round(ideal_rate, 3)))
    else:
        clamped_rate = 1.0

    # Strategy 3: Trim/extend bed music & room tone tail
    tail_excess_ms = max(0, actual_ms - (main_clips[-1].start_ms + main_clips[-1].duration_ms)) if main_clips else 0

    return {
        "actual_s": round(actual_ms / 1000.0, 2),
        "target_s": round(target_ms / 1000.0, 2),
        "delta_s": round(delta_ms / 1000.0, 2),
        "status": "on_target" if abs(delta_ms) <= 1000 else ("overtime" if delta_ms > 0 else "undertime"),
        "strategies": [
            {
                "id": "adjust_gaps",
                "label": "智能调整句间气口",
                "description": f"将 {len(gaps)} 处句间停顿平滑缩放至 120ms–900ms 区间，无损改变时长约 {gap_shift_ms / 1000.0:+.1f}s。",
                "estimated_delta_s": round(-gap_shift_ms / 1000.0, 2),
            },
            {
                "id": "trim_bed_outro",
                "label": "裁剪/延伸垫乐尾段",
                "description": f"调整 BGM 与环境底噪超过末句对白后的余量（当前尾段约 {tail_excess_ms / 1000.0:.1f}s）。",
                "estimated_delta_s": round(-min(delta_ms, tail_excess_ms) / 1000.0, 2) if delta_ms > 0 else round(-delta_ms / 1000.0, 2),
            },
            {
                "id": "rate_stretch",
                "label": f"无损统一变速 ({clamped_rate:.2f}x)",
                "description": "对主对白片段施加轻量等比变速并重排锚定音效（限制 0.92x–1.08x 保证音质自然）。",
                "recommended_rate": clamped_rate,
            },
            {
                "id": "auto",
                "label": "一键智能综合卡时长",
                "description": "优先微调气口 → 裁/延垫乐 → 仅在误差 >1.5s 时施加极轻 0.95x–1.05x 变速。",
            },
        ],
    }


def _reflow_main_and_anchors(
    tl: TimelineJSON,
    new_starts_by_id: dict[str, int],
    new_durs_by_id: dict[str, int],
) -> None:
    shifts: dict[str, int] = {}
    for tr in tl.tracks:
        for cl in tr.clips:
            if cl.clip_id in new_starts_by_id:
                shifts[cl.clip_id] = new_starts_by_id[cl.clip_id] - int(cl.start_ms)
                cl.start_ms = max(0, int(new_starts_by_id[cl.clip_id]))
            if cl.clip_id in new_durs_by_id:
                cl.duration_ms = max(200, int(new_durs_by_id[cl.clip_id]))
    for tr in tl.tracks:
        for cl in tr.clips:
            if cl.anchor_clip_id and cl.anchor_clip_id in shifts:
                cl.start_ms = max(0, int(cl.start_ms) + shifts[cl.anchor_clip_id])


def apply_clock_fit_strategy(
    timeline: TimelineJSON,
    target_duration_s: float,
    strategy: Literal["auto", "adjust_gaps", "trim_bed_outro", "rate_stretch"] = "auto",
) -> tuple[TimelineJSON, dict[str, Any]]:
    """Apply non-destructive clock-fit adjustments onto a cloned TimelineJSON."""
    tl = timeline.model_copy(deep=True)
    target_ms = max(1000, int(round(target_duration_s * 1000)))
    actions_taken: list[str] = []

    main_track = next((t for t in tl.tracks if t.track_type == TrackType.DIALOGUE_MAIN), None)
    main_clips = sorted(main_track.clips, key=lambda c: c.start_ms) if main_track else []

    def _do_gaps() -> None:
        if len(main_clips) < 2:
            return
        cur_end = _timeline_duration_ms(tl)
        delta_ms = cur_end - target_ms
        if abs(delta_ms) <= 300:
            return
        gaps = [
            max(0, int(main_clips[i + 1].start_ms) - (int(main_clips[i].start_ms) + int(main_clips[i].duration_ms)))
            for i in range(len(main_clips) - 1)
        ]
        total_gap = sum(gaps)
        if total_gap <= 0 and delta_ms > 0:
            return
        min_g, max_g = 120, 900
        new_starts: dict[str, int] = {main_clips[0].clip_id: int(main_clips[0].start_ms)}
        cursor = int(main_clips[0].start_ms) + int(main_clips[0].duration_ms)
        target_total_gap = max(len(gaps) * min_g, min(len(gaps) * max_g, total_gap - delta_ms))
        scale = (target_total_gap / total_gap) if total_gap > 0 else 1.0
        for i, g in enumerate(gaps):
            if total_gap > 0:
                ng = max(min_g, min(max_g, int(round(g * scale))))
            else:
                ng = max(min_g, min(max_g, int(round(-delta_ms / len(gaps)))))
            cursor += ng
            new_starts[main_clips[i + 1].clip_id] = cursor
            cursor += int(main_clips[i + 1].duration_ms)
        _reflow_main_and_anchors(tl, new_starts, {})
        actions_taken.append(f"已缩放 {len(gaps)} 处句间气口（目标总气口 {target_total_gap / 1000.0:.1f}s）")

    def _do_tail() -> None:
        dialogue_end = max([int(c.start_ms) + int(c.duration_ms) for c in main_clips] or [target_ms])
        desired_end = max(dialogue_end, target_ms)
        for tr in tl.tracks:
            if tr.track_type not in {TrackType.BGM, TrackType.ROOM_TONE} or not tr.clips:
                continue
            last_clip = max(tr.clips, key=lambda c: c.start_ms + c.duration_ms)
            if int(last_clip.start_ms) + int(last_clip.duration_ms) != desired_end:
                new_dur = max(500, desired_end - int(last_clip.start_ms))
                last_clip.duration_ms = new_dur
        actions_taken.append(f"已调整垫乐/底噪尾段至 {desired_end / 1000.0:.1f}s")

    def _do_rate(min_r: float, max_r: float) -> None:
        if not main_clips:
            return
        cur_end = _timeline_duration_ms(tl)
        delta_ms = cur_end - target_ms
        if abs(delta_ms) <= 500:
            return
        speech_ms = sum(int(c.duration_ms) for c in main_clips)
        if speech_ms <= 0:
            return
        ratio = max(min_r, min(max_r, speech_ms / max(500, speech_ms - delta_ms)))
        if abs(ratio - 1.0) < 0.005:
            return
        new_starts: dict[str, int] = {}
        new_durs: dict[str, int] = {}
        cursor = int(main_clips[0].start_ms)
        for idx, cl in enumerate(main_clips):
            if idx > 0:
                prev_end = int(main_clips[idx - 1].start_ms) + int(main_clips[idx - 1].duration_ms)
                gap = max(0, int(cl.start_ms) - prev_end)
                cursor += gap
            new_rate = max(0.5, min(2.0, round(float(cl.playback_rate or 1.0) * ratio, 3)))
            ndur = max(200, int(round(int(cl.duration_ms) / ratio)))
            cl.playback_rate = new_rate
            new_starts[cl.clip_id] = cursor
            new_durs[cl.clip_id] = ndur
            cursor += ndur
        _reflow_main_and_anchors(tl, new_starts, new_durs)
        actions_taken.append(f"已施加 {ratio:.3f}x 无损变速并重排锚定音效")

    if strategy == "adjust_gaps":
        _do_gaps()
    elif strategy == "trim_bed_outro":
        _do_tail()
    elif strategy == "rate_stretch":
        _do_rate(0.92, 1.08)
    else:
        _do_gaps()
        _do_tail()
        if abs(_timeline_duration_ms(tl) - target_ms) > 1500:
            _do_rate(0.95, 1.05)
            _do_tail()

    new_ms = _timeline_duration_ms(tl)
    return tl, {
        "strategy": strategy,
        "actions_taken": actions_taken,
        "new_duration_s": round(new_ms / 1000.0, 2),
        "remaining_delta_s": round((new_ms - target_ms) / 1000.0, 2),
    }
