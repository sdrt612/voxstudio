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


STAGE_LABELS_ZH: dict[str, str] = {
    "draft": "草稿",
    "review_1": "一审（初审中）",
    "review_2": "二审（复审中）",
    "review_3": "三审（终审中）",
    "final": "终审定稿",
    "initial_review": "一审（初审中）",
    "second_review": "二审（复审中）",
    "final_review": "三审（终审中）",
    "approved": "终审定稿",
    "rejected": "已驳回",
}

PRESET_COVER_PALETTES: dict[str, tuple[tuple[int, int, int], tuple[int, int, int], tuple[int, int, int]]] = {
    "midnight-wave": ((11, 18, 32), (14, 116, 144), (56, 189, 248)),
    "amber-noir": ((24, 16, 12), (146, 64, 14), (251, 191, 36)),
    "crimson-drama": ((28, 11, 18), (159, 18, 57), (251, 113, 133)),
    "emerald-radio": ((8, 28, 24), (4, 120, 87), (52, 211, 153)),
    "violet-story": ((19, 13, 35), (109, 40, 217), (167, 139, 250)),
    "slate-studio": ((15, 23, 42), (51, 65, 85), (148, 163, 184)),
}


def _stage_label_zh(stage: str) -> str:
    return STAGE_LABELS_ZH.get(stage, stage or "草稿")


def _discover_cjk_font_name() -> str:
    """Register and return a ReportLab font name capable of rendering Simplified Chinese."""
    from reportlab.pdfbase import pdfmetrics
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
    from reportlab.pdfbase.ttfonts import TTFont

    registered = "VoxCJK"
    if registered in pdfmetrics.getRegisteredFontNames():
        return registered

    candidates = [
        Path("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"),
        Path("/usr/share/fonts/truetype/wqy/wqy-microhei.ttc"),
        Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
        Path("/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf"),
        Path("/usr/share/fonts/truetype/arphic/uming.ttc"),
    ]
    for fp in candidates:
        if fp.exists():
            try:
                if fp.suffix.lower() == ".ttc":
                    pdfmetrics.registerFont(TTFont(registered, str(fp), subfontIndex=0))
                else:
                    pdfmetrics.registerFont(TTFont(registered, str(fp)))
                return registered
            except Exception:
                continue

    fallback = "STSong-Light"
    if fallback not in pdfmetrics.getRegisteredFontNames():
        pdfmetrics.registerFont(UnicodeCIDFont(fallback))
    return fallback


def _discover_pil_cjk_font(size: int) -> Any:
    from PIL import ImageFont

    candidates = [
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
    ]
    for fp in candidates:
        if Path(fp).exists():
            try:
                return ImageFont.truetype(fp, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def render_preset_cover_jpeg(
    preset: str | None,
    title: str,
    subtitle: str,
    size: int = 800,
) -> bytes:
    """Generate a broadcast-styled square JPEG cover image when no custom cover is uploaded."""
    from PIL import Image, ImageDraw

    bg, mid, accent = PRESET_COVER_PALETTES.get(preset or "", PRESET_COVER_PALETTES["midnight-wave"])
    img = Image.new("RGB", (size, size), bg)
    draw = ImageDraw.Draw(img)

    for y in range(0, size, 4):
        t = y / max(1, size - 1)
        r = int(bg[0] * (1 - t) + mid[0] * t * 0.62)
        g = int(bg[1] * (1 - t) + mid[1] * t * 0.62)
        b = int(bg[2] * (1 - t) + mid[2] * t * 0.62)
        draw.rectangle([0, y, size, y + 4], fill=(r, g, b))

    bar_count = 36
    base_y = int(size * 0.54)
    gap = (size - 160) / bar_count
    for i in range(bar_count):
        env = math.sin(math.pi * (i + 0.5) / bar_count)
        wave = 0.35 + 0.65 * abs(math.sin(i * 0.65 + 0.8))
        h = int(16 + env * wave * 130)
        x = int(80 + i * gap)
        draw.rounded_rectangle([x, base_y - h // 2, x + max(5, int(gap * 0.56)), base_y + h // 2], radius=4, fill=accent)

    title_font = _discover_pil_cjk_font(52)
    sub_font = _discover_pil_cjk_font(28)
    badge_font = _discover_pil_cjk_font(22)
    draw.text((76, 86), "VOXSTUDIO", fill=accent, font=badge_font)
    clean_title = (title or "VoxStudio 声音作品").strip()[:16]
    clean_sub = (subtitle or "广电级声音作品").strip()[:28]
    draw.text((76, int(size * 0.72)), clean_title, fill=(248, 250, 252), font=title_font)
    draw.text((76, int(size * 0.83)), clean_sub, fill=(203, 213, 225), font=sub_font)

    out = io.BytesIO()
    img.save(out, format="JPEG", quality=92)
    return out.getvalue()


def _build_asset_line_lookup(script_ir: ScriptIR | None) -> tuple[dict[str, Any], dict[str, Any]]:
    asset_to_line: dict[str, Any] = {}
    asset_to_scene: dict[str, Any] = {}
    if script_ir is None:
        return asset_to_line, asset_to_scene
    for sc in script_ir.scenes:
        for ln in sc.lines:
            for tk in ln.takes:
                if tk.media_asset_id:
                    asset_to_line[tk.media_asset_id] = ln
                    asset_to_scene[tk.media_asset_id] = sc
    return asset_to_line, asset_to_scene


def generate_srt_and_lrc(
    timeline: TimelineJSON,
    script_ir: ScriptIR | None,
    asset_summaries: dict[str, str] | None = None,
) -> tuple[str, str]:
    """Generate synchronized .srt and .lrc subtitle files from dialogue tracks + ScriptIR + reverse asset lookup."""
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
    asset_to_line, asset_to_scene = _build_asset_line_lookup(script_ir)
    summaries = asset_summaries or {}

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
        if ln is None and cl.media_asset_id in asset_to_line:
            ln = asset_to_line[cl.media_asset_id]
            sc = asset_to_scene.get(cl.media_asset_id)

        if (
            sc is not None
            and sc.production_mode == "seed_audio_omni"
            and len(sc.lines) > 1
            and ln is not None
            and sc.lines[0].line_id == ln.line_id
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
                text = (x.text or "").strip() or (cl.display_label or summaries.get(cl.media_asset_id, ""))
                entries.append((cursor, min(end_ms, cursor + part_dur), speaker, text))
                cursor += part_dur
        elif ln is not None:
            speaker = char_names.get(ln.character_id, "")
            text = (ln.text or "").strip() or (cl.display_label or summaries.get(cl.media_asset_id, "") or "对白片段")
            entries.append((start_ms, end_ms, speaker, text))
        else:
            label = (cl.display_label or summaries.get(cl.media_asset_id, "") or "未关联台词片段").strip()
            entries.append((start_ms, end_ms, "", label))

    srt_blocks: list[str] = []
    lrc_lines: list[str] = ["[ti:VoxStudio Export]", "[by:VoxStudio]"]
    for idx, (st, ed, sp, txt) in enumerate(entries, start=1):
        full = f"{sp}：{txt}" if sp else txt
        srt_blocks.append(f"{idx}\n{_fmt_srt_ts(st)} --> {_fmt_srt_ts(ed)}\n{full}\n")
        lrc_lines.append(f"[{_fmt_lrc_ts(st)}] {full}")

    return ("\n".join(srt_blocks).strip() + "\n" if srt_blocks else ""), "\n".join(lrc_lines).strip() + "\n"


def extract_chapters_ffmetadata(
    timeline: TimelineJSON,
    script_ir: ScriptIR | None,
    episode_title: str,
    project_title: str,
    asset_summaries: dict[str, str] | None = None,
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
    _, asset_to_scene = _build_asset_line_lookup(script_ir)

    spans: dict[str, list[int]] = {}
    for tr in timeline.tracks:
        for cl in tr.clips:
            sid: str | None = None
            if cl.linked_line_id and cl.linked_line_id in line_to_scene_id:
                sid = line_to_scene_id[cl.linked_line_id]
            elif cl.media_asset_id in asset_to_scene:
                sid = asset_to_scene[cl.media_asset_id].scene_id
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
        chapters.append({"title": episode_title or "全集", "start_ms": 0, "end_ms": total_ms})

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


def _soft_limit(audio: np.ndarray, threshold_dbtp: float = -2.6, ceiling_dbtp: float = -1.6) -> np.ndarray:
    thresh = float(math.pow(10.0, threshold_dbtp / 20.0))
    ceil_lin = float(math.pow(10.0, ceiling_dbtp / 20.0))
    headroom = max(1e-6, ceil_lin - thresh)
    mag = np.abs(audio)
    over = mag > thresh
    if not np.any(over):
        return audio
    out = audio.copy()
    compressed = thresh + headroom * np.tanh((mag[over] - thresh) / headroom)
    out[over] = np.sign(audio[over]) * compressed
    peak = float(np.max(np.abs(out)))
    if peak > ceil_lin and peak > 1e-9:
        out *= ceil_lin / peak
    return out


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
    for _ in range(3):
        cur_lufs, _ = measure_loudness_and_true_peak(arr, sr)
        if not (math.isfinite(cur_lufs) and cur_lufs > -60.0):
            break
        err = target_lufs - cur_lufs
        if abs(err) <= 0.15:
            break
        arr *= float(math.pow(10.0, err / 20.0))
        arr = _soft_limit(arr, threshold_dbtp=max_tp_dbtp - 1.1, ceiling_dbtp=max_tp_dbtp - 0.15)
    ceil_lin = float(math.pow(10.0, (max_tp_dbtp - 0.15) / 20.0))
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


def _build_cjk_pdf_report(
    *,
    project_title: str,
    episode_title: str,
    stage_label: str,
    compliance_label: str,
    is_final_compliant: bool,
    now_str: str,
    duration_ms: int,
    master_lufs: float,
    master_tp: float,
    podcast_lufs: float,
    podcast_tp: float,
    bc_pass: bool,
    has_dialogue: bool,
    chapters: list[dict[str, Any]],
    annotations: list[ReviewAnnotation],
) -> bytes:
    """Render a real Simplified Chinese broadcast QA & 3-stage sign-off PDF via ReportLab."""
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.units import mm
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    font_name = _discover_cjk_font_name()
    buf = io.BytesIO()
    doc = SimpleDocTemplate(
        buf,
        pagesize=A4,
        leftMargin=16 * mm,
        rightMargin=16 * mm,
        topMargin=16 * mm,
        bottomMargin=16 * mm,
        title=f"VoxStudio 三审三校签字质检报告 - {project_title}",
    )

    h1 = ParagraphStyle("H1", fontName=font_name, fontSize=17, leading=24, textColor=colors.HexColor("#0f172a"), spaceAfter=4)
    h2 = ParagraphStyle("H2", fontName=font_name, fontSize=12, leading=18, textColor=colors.HexColor("#0369a1"), spaceBefore=10, spaceAfter=5)
    body = ParagraphStyle("Body", fontName=font_name, fontSize=9.5, leading=14, textColor=colors.HexColor("#1e293b"))
    banner_color = "#065f46" if is_final_compliant else "#92400e"
    banner_bg = "#d1fae5" if is_final_compliant else "#fef3c7"
    banner_style = ParagraphStyle("Banner", fontName=font_name, fontSize=10, leading=15, textColor=colors.HexColor(banner_color))

    open_cnt = sum(1 for a in annotations if a.status == "open")
    res_cnt = sum(1 for a in annotations if a.status == "resolved")
    story: list[Any] = [
        Paragraph("VoxStudio 广电三审三校签字质检报告", h1),
        Spacer(1, 2 * mm),
    ]

    banner_tbl = Table([[Paragraph(f"<b>交付级别：</b>{html.escape(compliance_label)}", banner_style)]], colWidths=[178 * mm])
    banner_tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor(banner_bg)),
                ("BOX", (0, 0), (-1, -1), 0.75, colors.HexColor(banner_color)),
                ("TOPPADDING", (0, 0), (-1, -1), 6),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
                ("LEFTPADDING", (0, 0), (-1, -1), 10),
            ]
        )
    )
    story.append(banner_tbl)
    story.append(Spacer(1, 5 * mm))

    info_rows = [
        ["作品名称", project_title, "剧集 / 期数", episode_title],
        ["审核阶段", stage_label, "成片时长", f"{_fmt_mmss(duration_ms)} ({duration_ms} ms)"],
        ["生成时间", now_str, "对白轨校验", "有对白片段" if has_dialogue else "异常：无对白片段"],
        [
            "广电母带 WAV",
            f"{master_lufs:.2f} LUFS / {master_tp:.2f} dBTP ({'合规' if bc_pass else '需复核'})",
            "播客分发 M4A",
            f"{podcast_lufs:.2f} LUFS / {podcast_tp:.2f} dBTP",
        ],
        ["批注汇总", f"共 {len(annotations)} 条（待处理 {open_cnt} / 已闭环 {res_cnt}）", "标准目标", "母带 -23 LUFS / 播客 -16 LUFS"],
    ]
    info_tbl = Table(
        [[Paragraph(html.escape(str(cell)), body) for cell in row] for row in info_rows],
        colWidths=[28 * mm, 61 * mm, 28 * mm, 61 * mm],
    )
    info_tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (0, -1), colors.HexColor("#f1f5f9")),
                ("BACKGROUND", (2, 0), (2, -1), colors.HexColor("#f1f5f9")),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
                ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ("TOPPADDING", (0, 0), (-1, -1), 5),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
                ("LEFTPADDING", (0, 0), (-1, -1), 6),
                ("RIGHTPADDING", (0, 0), (-1, -1), 6),
            ]
        )
    )
    story.append(info_tbl)

    story.append(Paragraph("章节标记（Chapters）", h2))
    ch_data = [[Paragraph("序号", body), Paragraph("时间区间", body), Paragraph("章节标题", body)]]
    for idx, ch in enumerate(chapters, start=1):
        ch_data.append(
            [
                Paragraph(f"{idx:02d}", body),
                Paragraph(f"{_fmt_mmss(int(ch['start_ms']))} - {_fmt_mmss(int(ch['end_ms']))}", body),
                Paragraph(html.escape(str(ch["title"])), body),
            ]
        )
    ch_tbl = Table(ch_data, colWidths=[16 * mm, 42 * mm, 120 * mm])
    ch_tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#e2e8f0")),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
                ("TOPPADDING", (0, 0), (-1, -1), 4),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
                ("LEFTPADDING", (0, 0), (-1, -1), 6),
            ]
        )
    )
    story.append(ch_tbl)

    story.append(Paragraph("三审三校打点批注", h2))
    ann_data = [[Paragraph("时间", body), Paragraph("阶段", body), Paragraph("状态", body), Paragraph("审片人", body), Paragraph("批注内容", body)]]
    if annotations:
        for a in annotations:
            ann_data.append(
                [
                    Paragraph(_fmt_mmss(a.timestamp_ms), body),
                    Paragraph(html.escape(_stage_label_zh(str(a.stage))), body),
                    Paragraph("已闭环" if a.status == "resolved" else "待处理", body),
                    Paragraph(html.escape(a.reviewer_name or a.reviewer_id), body),
                    Paragraph(html.escape(a.comment), body),
                ]
            )
    else:
        ann_data.append([Paragraph("—", body), Paragraph("—", body), Paragraph("—", body), Paragraph("—", body), Paragraph("暂无批注记录", body)])
    ann_tbl = Table(ann_data, colWidths=[18 * mm, 24 * mm, 18 * mm, 26 * mm, 92 * mm])
    ann_tbl.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#e2e8f0")),
                ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("TOPPADDING", (0, 0), (-1, -1), 4),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
                ("LEFTPADDING", (0, 0), (-1, -1), 5),
            ]
        )
    )
    story.append(ann_tbl)

    story.append(Paragraph("三级审核签字栏", h2))
    sig_cells = [
        [
            Paragraph("<b>一审（初审）签字：</b><br/><br/>日期：______-__-__", body),
            Paragraph("<b>二审（复审）签字：</b><br/><br/>日期：______-__-__", body),
            Paragraph("<b>三审（终审）签字：</b><br/><br/>日期：______-__-__", body),
        ]
    ]
    sig_tbl = Table(sig_cells, colWidths=[59 * mm, 59 * mm, 60 * mm], rowHeights=[24 * mm])
    sig_tbl.setStyle(
        TableStyle(
            [
                ("GRID", (0, 0), (-1, -1), 0.6, colors.HexColor("#94a3b8")),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ("TOPPADDING", (0, 0), (-1, -1), 6),
                ("LEFTPADDING", (0, 0), (-1, -1), 7),
            ]
        )
    )
    story.append(sig_tbl)

    doc.build(story)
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
    has_dialogue: bool = True,
) -> tuple[bytes, str, str]:
    now_str = datetime.now(UTC).strftime("%Y-%m-%d %H:%M UTC")
    open_cnt = sum(1 for a in annotations if a.status == "open")
    res_cnt = sum(1 for a in annotations if a.status == "resolved")
    bc_pass = has_dialogue and master_tp <= -1.5 and abs(master_lufs - (-23.0)) <= 2.0
    is_final_compliant = review_stage in {"final", "approved"} and bc_pass and has_dialogue
    compliance_status = "final_compliant" if is_final_compliant else "draft_preview"
    stage_label = _stage_label_zh(review_stage)
    compliance_label = (
        "正式合规交付包（已终审定稿）"
        if is_final_compliant
        else (
            "草稿预览包（未终审定稿，仅供内部审听）"
            if has_dialogue
            else "异常草稿包（缺少对白片段，严禁对外播发）"
        )
    )

    pdf_bytes = _build_cjk_pdf_report(
        project_title=project_title,
        episode_title=episode_title,
        stage_label=stage_label,
        compliance_label=compliance_label,
        is_final_compliant=is_final_compliant,
        now_str=now_str,
        duration_ms=duration_ms,
        master_lufs=master_lufs,
        master_tp=master_tp,
        podcast_lufs=podcast_lufs,
        podcast_tp=podcast_tp,
        bc_pass=bc_pass,
        has_dialogue=has_dialogue,
        chapters=chapters,
        annotations=annotations,
    )

    ch_rows = "".join(
        f"<tr><td>{i}</td><td>{_fmt_mmss(int(c['start_ms']))} - {_fmt_mmss(int(c['end_ms']))}</td><td>{html.escape(str(c['title']))}</td></tr>"
        for i, c in enumerate(chapters, start=1)
    )
    ann_rows = "".join(
        f"<tr><td>{_fmt_mmss(a.timestamp_ms)}</td><td>{html.escape(_stage_label_zh(str(a.stage)))}</td><td>{'已闭环' if a.status == 'resolved' else '待处理'}</td><td>{html.escape(a.reviewer_name or a.reviewer_id)}</td><td>{html.escape(a.comment)}</td></tr>"
        for a in annotations
    ) or "<tr><td colspan='5'>暂无批注记录</td></tr>"

    banner_cls = "banner-pass" if is_final_compliant else "banner-warn"
    html_doc = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>三审三校签字质检报告 - {html.escape(project_title)} / {html.escape(episode_title)}</title>
<style>
  body {{ font-family: -apple-system, "PingFang SC", "Microsoft YaHei", "WenQuanYi Zen Hei", sans-serif; color: #18181b; max-width: 900px; margin: 32px auto; padding: 0 24px; line-height: 1.6; }}
  h1 {{ font-size: 22px; border-bottom: 2px solid #0ea5e9; padding-bottom: 8px; }}
  h2 {{ font-size: 16px; margin-top: 24px; }}
  .banner-pass {{ background: #d1fae5; color: #065f46; border: 1px solid #059669; padding: 10px 14px; border-radius: 8px; font-weight: 700; margin-bottom: 14px; }}
  .banner-warn {{ background: #fef3c7; color: #92400e; border: 1px solid #d97706; padding: 10px 14px; border-radius: 8px; font-weight: 700; margin-bottom: 14px; }}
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
<div class="{banner_cls}">交付级别：{html.escape(compliance_label)}</div>
<div class="grid">
  <div><strong>作品名称：</strong>{html.escape(project_title)}</div>
  <div><strong>剧集/期数：</strong>{html.escape(episode_title)}</div>
  <div><strong>当前审核阶段：</strong>{html.escape(stage_label)}</div>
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
    return pdf_bytes, html_doc, compliance_status


def build_delivery_package_zip(
    *,
    master_wav: bytes,
    timeline: TimelineJSON,
    script_ir: ScriptIR | None,
    project_title: str,
    episode_title: str,
    review_stage: str,
    cover_bytes: bytes | None,
    cover_preset: str | None = None,
    asset_summaries: dict[str, str] | None = None,
    annotations: list[ReviewAnnotation],
) -> tuple[bytes, dict[str, Any]]:
    """Assemble full broadcast + podcast compliance delivery ZIP."""
    audio, sr = read_wav_float32(master_wav)
    measured_lufs, measured_tp = measure_loudness_and_true_peak(audio, sr)
    duration_ms = int(round(audio.shape[0] * 1000.0 / max(1, sr)))
    has_dialogue = any(
        tr.track_type in {TrackType.DIALOGUE_MAIN, TrackType.DIALOGUE_OVERLAP} and bool(tr.clips)
        for tr in timeline.tracks
    )

    effective_cover = cover_bytes or render_preset_cover_jpeg(cover_preset, project_title, episode_title)
    srt_text, lrc_text = generate_srt_and_lrc(timeline, script_ir, asset_summaries=asset_summaries)
    ffmeta_text, chapters = extract_chapters_ffmetadata(
        timeline, script_ir, episode_title, project_title, asset_summaries=asset_summaries
    )
    m4a_bytes, podcast_metrics = transcode_podcast_m4a_16lufs(master_wav, effective_cover, ffmeta_text)
    pdf_bytes, html_report, compliance_status = build_qa_signoff_pdf_and_html(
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
        has_dialogue=has_dialogue,
    )

    manifest: dict[str, Any] = {
        "project_title": project_title,
        "episode_title": episode_title,
        "review_stage": review_stage,
        "review_stage_label": _stage_label_zh(review_stage),
        "compliance_status": compliance_status,
        "compliance_label": "正式合规交付包" if compliance_status == "final_compliant" else "草稿预览包（未终审）",
        "has_dialogue_clips": has_dialogue,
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
            "cover_embedded": bool(effective_cover),
            "cover_source": "custom" if cover_bytes else "preset_generated",
            "chapters_count": len(chapters),
        },
        "subtitles": {
            "srt": "03_subtitles.srt",
            "lrc": "04_lyrics.lrc",
            "has_entries": bool(srt_text.strip()),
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
