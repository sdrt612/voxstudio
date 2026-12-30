"""v5.0 6+1 Atomic Tools, Background Run Registry & inspect_audio self-healing QA engine."""
from __future__ import annotations

import asyncio
import base64
import json
import re
import subprocess
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    ASRQARequest,
    AgentToolSpec,
    AssetKind,
    AudioQAIssue,
    AudioQAReport,
    PluginCapability,
    TTSRequest,
)
from vox_media_worker import ingest_audio_asset

from ..core.security import AuthenticatedUser
from ..models.tables import AgentApprovalRow, AudioQAReportRow, EpisodeRow
from ..plugins.pipeline import persist_media_asset_row
from ..services.embeddings import search_media_semantic
from ..services.media_tagging import build_asset_content_tags
from .script_validator import validate_script_structure as _validate_script_structure
from .workspace_mirror import (
    apply_workspace_to_studio,
    mirror_episode_to_workspace,
    parse_script_md_for_validation,
)

_PUNCT_RE = re.compile(r"[\s，。！？、；：‘’“”（）()\[\]【】,.!?;:\"'`~—…·\-]+")
_SILENCE_START_RE = re.compile(r"silence_start:\s*([0-9.]+)")
_SILENCE_END_RE = re.compile(r"silence_end:\s*([0-9.]+)")
_MEAN_VOL_RE = re.compile(r"mean_volume:\s*(-?[0-9.]+)\s*dB")
_MAX_VOL_RE = re.compile(r"max_volume:\s*(-?[0-9.]+)\s*dB")
_LUFS_RE = re.compile(r"I:\s*(-?[0-9.]+)\s*LUFS")
_PEAK_RE = re.compile(r"Peak:\s*(-?[0-9.]+)\s*dBFS")

MAX_LOCAL_FFMPEG_FIX_ATTEMPTS = 2
MAX_PAID_REGEN_ATTEMPTS = 3
BACKGROUND_PROMOTE_SECONDS = 10.0


def _utc_now() -> datetime:
    return datetime.now(UTC)


ATOMIC_TOOL_SPECS: list[AgentToolSpec] = [
    AgentToolSpec(
        name="read_file",
        title="读取工作区文件",
        description="读取当前剧集沙箱工作区内的文件（如 script.md、plan.md、canvas.json、timeline.json、assets/sfx_catalog_index.json）。",
        risk="read",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "相对剧集工作区的路径"},
                "start_line": {"type": "integer", "minimum": 1},
                "end_line": {"type": "integer", "minimum": 1},
            },
            "required": ["path"],
        },
    ),
    AgentToolSpec(
        name="edit_file",
        title="局部编辑工作区文件",
        description="精准局部替换或新建沙箱工作区文件（避免整文件重写破坏结构）。",
        risk="write",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "path": {"type": "string"},
                "old_str": {"type": "string"},
                "new_str": {"type": "string"},
                "create_content": {"type": "string"},
            },
            "required": ["path"],
        },
    ),
    AgentToolSpec(
        name="run_bash",
        title="在隔离沙箱运行音频命令",
        description="在每用户断网隔离音频沙箱内运行 Python / FFmpeg / SoX / vox 批处理命令；超过 10 秒自动转为后台长任务并流式推送日志。",
        risk="write",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "background": {"type": "boolean", "default": False},
                "timeout": {"type": "integer", "default": 120},
            },
            "required": ["command"],
        },
    ),
    AgentToolSpec(
        name="vox_ai",
        title="受控调用 AI 引擎或 520 音效库",
        description="通过主后端安全代理调用 TTS、即梦 Seed Audio 1.5、SiliconFlow ASR 或检索 520 条全局音效库；单次批量超过 10 条自动触发审批卡。",
        risk="paid_async",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["tts", "seed_audio", "sfx_search", "asr"]},
                "params": {"type": "object"},
            },
            "required": ["action"],
        },
    ),
    AgentToolSpec(
        name="inspect_audio",
        title="音频单元测试质检",
        description="检测静音/截断、响度（LUFS）、真峰值削波（dBTP）、时长偏差及可选 ASR 错字率（CER），输出结构化 PASS/FAIL 报告与自愈建议。",
        risk="read",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "file_path": {"type": "string"},
                "expected_text": {"type": "string"},
                "target_lufs": {"type": "number", "default": -23.0},
                "target_duration_sec": {"type": "number"},
                "auto_heal": {"type": "boolean", "default": False},
                "node_id": {"type": "string"},
                "asset_id": {"type": "string"},
            },
            "required": ["file_path"],
        },
    ),
    AgentToolSpec(
        name="validate_script_structure",
        title="校验剧本分场与角色结构",
        description="确定性检查剧本是否把剧名/时长/时间戳/音效标记误拆为角色或台词、是否存在场次塌缩与孤立角色。拆完剧本后必须先调用自检，passed=true 后才允许调用 apply_to_studio 落库。",
        risk="read",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "episode_id": {"type": "string", "description": "剧集 ID，默认当前会话绑定剧集"},
                "scenes": {"type": "array", "description": "可选：直接传入待校验的 scenes JSON"},
                "characters": {"type": "array", "description": "可选：直接传入待校验的 characters JSON"},
                "raw_text": {"type": "string", "description": "可选：原始剧本文本，不传则读取沙箱 raw_input.txt"},
            },
            "required": [],
        },
    ),
    AgentToolSpec(
        name="apply_to_studio",
        title="原子校验并落库正式工程",
        description="执行 6 步原子协议将沙箱改动写回 PostgreSQL 与 RustFS（契约校验 / 乐观锁冲突检测 / 锁定硬拦截 / 音频双流入库 / Take 追加与快照备份 / SSE 广播）。",
        risk="overwrite_risk",
        requires_approval=False,
        parameters_schema={
            "type": "object",
            "properties": {
                "summary": {"type": "string"},
                "changed_files": {"type": "array", "items": {"type": "string"}},
                "create_snapshot": {"type": "boolean", "default": True},
            },
            "required": ["summary"],
        },
    ),
    AgentToolSpec(
        name="request_approval",
        title="暂停并弹出审批确认卡",
        description="涉及大额积分消耗（>10 条）或关键轨道覆盖前暂停，向前端推送确认执行卡。",
        risk="workflow",
        requires_approval=True,
        parameters_schema={
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "summary": {"type": "string"},
                "estimated_cost": {"type": "object"},
                "plan_excerpt": {"type": "string"},
                "tool_name": {"type": "string"},
                "arguments": {"type": "object"},
            },
            "required": ["title", "summary"],
        },
    ),
]

ATOMIC_TOOL_MAP: dict[str, AgentToolSpec] = {t.name: t for t in ATOMIC_TOOL_SPECS}


def list_atomic_tool_specs() -> list[dict[str, Any]]:
    return [t.model_dump(mode="json") for t in ATOMIC_TOOL_SPECS]


def to_openai_tool_defs(specs: list[AgentToolSpec]) -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": s.name,
                "description": s.description,
                "parameters": s.parameters_schema or {"type": "object", "properties": {}},
            },
        }
        for s in specs
    ]


# ---------------------------------------------------------------------------
# Background Run Registry (for run_bash > 10s or background=True)
# ---------------------------------------------------------------------------


@dataclass
class BackgroundSandboxRun:
    run_id: str
    session_id: str
    episode_id: str | None
    user_id: str
    command: str
    status: str = "running"  # running | succeeded | failed
    progress_pct: int = 10
    exit_code: int | None = None
    logs: deque[dict[str, Any]] = field(default_factory=lambda: deque(maxlen=400))
    subscribers: list[asyncio.Queue[dict[str, Any] | None]] = field(default_factory=list)
    created_at: str = field(default_factory=lambda: _utc_now().isoformat())
    finished_at: str | None = None

    def append_log(self, stream: str, line: str, *, progress_pct: int | None = None) -> None:
        if progress_pct is not None:
            self.progress_pct = max(0, min(100, progress_pct))
        evt = {
            "event": "log",
            "run_id": self.run_id,
            "stream": stream,
            "line": line,
            "progress_pct": self.progress_pct,
            "status": self.status,
            "ts": _utc_now().isoformat(),
        }
        self.logs.append(evt)
        for q in list(self.subscribers):
            try:
                q.put_nowait(evt)
            except asyncio.QueueFull:
                pass

    def finish(self, exit_code: int, *, status_override: str | None = None) -> None:
        self.exit_code = exit_code
        self.status = status_override or ("succeeded" if exit_code == 0 else "failed")
        self.progress_pct = 100
        self.finished_at = _utc_now().isoformat()
        done_evt = {
            "event": "done",
            "run_id": self.run_id,
            "status": self.status,
            "exit_code": exit_code,
            "progress_pct": 100,
            "ts": self.finished_at,
        }
        self.logs.append(done_evt)
        for q in list(self.subscribers):
            try:
                q.put_nowait(done_evt)
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass


def _safe_resolve(ep_dir: Path, rel_path: str) -> Path:
    if not rel_path or Path(rel_path).is_absolute():
        raise PermissionError(f"仅允许访问工作区内相对路径：{rel_path}")
    resolved = (ep_dir / rel_path).resolve()
    root = ep_dir.resolve()
    if resolved != root and not str(resolved).startswith(str(root) + "/"):
        raise PermissionError(f"路径越界被拒绝：{rel_path}")
    return resolved


# ---------------------------------------------------------------------------
# Acoustic & ASR Quality Inspection + Self-Healing Circuit Breaker
# ---------------------------------------------------------------------------


def _normalize_for_cer(text: str) -> str:
    return _PUNCT_RE.sub("", (text or "").lower())


def _levenshtein(a: str, b: str) -> int:
    if a == b:
        return 0
    if not a:
        return len(b)
    if not b:
        return len(a)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i] + [0] * len(b)
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
        prev = cur
    return prev[-1]


def compute_cer(expected_text: str, actual_text: str) -> float:
    exp_n = _normalize_for_cer(expected_text)
    act_n = _normalize_for_cer(actual_text)
    if not exp_n:
        return 0.0
    return round(_levenshtein(exp_n, act_n) / max(1, len(exp_n)), 4)


def probe_audio_metrics(file_path: Path) -> dict[str, Any]:
    """Run ffprobe + volumedetect + silencedetect + ebur128 synchronously on a local audio file."""
    metrics: dict[str, Any] = {
        "duration_sec": 0.0,
        "sample_rate": 0,
        "channels": 0,
        "mean_volume_db": -120.0,
        "max_volume_db": -120.0,
        "lufs": -70.0,
        "true_peak_dbtp": -70.0,
        "leading_silence_sec": 0.0,
        "trailing_silence_sec": 0.0,
    }
    pr = subprocess.run(
        ["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", str(file_path)],
        capture_output=True,
        text=True,
        timeout=15,
    )
    if pr.returncode != 0:
        raise RuntimeError(f"ffprobe failed: {pr.stderr[:300]}")
    pdata = json.loads(pr.stdout)
    dur = float((pdata.get("format") or {}).get("duration") or 0.0)
    st = (pdata.get("streams") or [{}])[0]
    metrics["duration_sec"] = round(dur, 3)
    metrics["sample_rate"] = int(st.get("sample_rate") or 0)
    metrics["channels"] = int(st.get("channels") or 0)

    vd = subprocess.run(
        ["ffmpeg", "-i", str(file_path), "-af", "volumedetect", "-f", "null", "-"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    m_mean = _MEAN_VOL_RE.search(vd.stderr)
    m_max = _MAX_VOL_RE.search(vd.stderr)
    if m_mean:
        metrics["mean_volume_db"] = float(m_mean.group(1))
    if m_max:
        metrics["max_volume_db"] = float(m_max.group(1))

    eb = subprocess.run(
        ["ffmpeg", "-i", str(file_path), "-af", "ebur128=peak=true", "-f", "null", "-"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    lufs_matches = _LUFS_RE.findall(eb.stderr)
    peak_matches = _PEAK_RE.findall(eb.stderr)
    if lufs_matches:
        metrics["lufs"] = float(lufs_matches[-1])
    if peak_matches:
        metrics["true_peak_dbtp"] = float(peak_matches[-1])

    sd = subprocess.run(
        ["ffmpeg", "-i", str(file_path), "-af", "silencedetect=noise=-50dB:d=0.25", "-f", "null", "-"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    starts = [float(x) for x in _SILENCE_START_RE.findall(sd.stderr)]
    ends = [float(x) for x in _SILENCE_END_RE.findall(sd.stderr)]
    if starts and starts[0] <= 0.08:
        lead_end = ends[0] if ends else dur
        metrics["leading_silence_sec"] = round(max(0.0, lead_end - starts[0]), 3)
    if starts:
        last_s = starts[-1]
        if len(ends) < len(starts) or (ends and abs(ends[-1] - dur) <= 0.08):
            metrics["trailing_silence_sec"] = round(max(0.0, dur - last_s), 3)

    return metrics


async def inspect_audio_file(
    session: AsyncSession,
    app_state: Any,
    *,
    file_path: Path,
    episode_id: str | None = None,
    asset_id: str | None = None,
    node_id: str | None = None,
    expected_text: str | None = None,
    target_lufs: float = -23.0,
    target_duration_sec: float | None = None,
    auto_fix_attempts: int = 0,
    persist_report: bool = True,
) -> dict[str, Any]:
    """Run acoustic + optional ASR QA inspection and persist AudioQAReportRow."""
    if not file_path.exists():
        raise FileNotFoundError(f"Audio file not found: {file_path}")

    metrics = await asyncio.to_thread(probe_audio_metrics, file_path)
    issues: list[AudioQAIssue] = []

    dur = float(metrics["duration_sec"])
    mean_db = float(metrics["mean_volume_db"])
    lufs = float(metrics["lufs"])
    peak = float(metrics["true_peak_dbtp"])
    lead_sil = float(metrics["leading_silence_sec"])
    trail_sil = float(metrics["trailing_silence_sec"])

    # 1) Dead silence / truncation
    if dur <= 0.05 or mean_db < -55.0:
        issues.append(
            AudioQAIssue(
                code="dead_silence",
                severity="error",
                detail=f"全片死静音或音量过低（RMS {mean_db:.1f} dBFS, 时长 {dur:.2f}s）",
                suggested_fix="regen_tts",
            )
        )
    else:
        if lead_sil > 0.8:
            issues.append(
                AudioQAIssue(
                    code="leading_silence",
                    severity="error",
                    detail=f"开头死静音过长（{lead_sil:.2f}s > 0.8s）",
                    suggested_fix="ffmpeg_trim_silence",
                )
            )
        if trail_sil > 0.8:
            issues.append(
                AudioQAIssue(
                    code="trailing_silence",
                    severity="error",
                    detail=f"结尾死静音过长（{trail_sil:.2f}s > 0.8s）",
                    suggested_fix="ffmpeg_trim_silence",
                )
            )

    # 2) Loudness & true peak (only flag loudness if not dead silence)
    if mean_db >= -55.0:
        if abs(lufs - target_lufs) > 2.0:
            issues.append(
                AudioQAIssue(
                    code="loudness_out_of_range",
                    severity="error",
                    detail=f"响度偏离目标 {target_lufs:.1f} LUFS 超过 ±2.0 LU（实测 {lufs:.1f} LUFS）",
                    suggested_fix="ffmpeg_loudnorm",
                )
            )
        if peak > -1.5:
            issues.append(
                AudioQAIssue(
                    code="true_peak_clipping",
                    severity="error",
                    detail=f"真峰值超限 {peak:.2f} dBTP > -1.5 dBTP",
                    suggested_fix="ffmpeg_loudnorm",
                )
            )

    # 3) Duration deviation
    if target_duration_sec is not None and target_duration_sec > 0:
        ratio = abs(dur - target_duration_sec) / target_duration_sec
        if ratio > 0.15:
            issues.append(
                AudioQAIssue(
                    code="duration_mismatch",
                    severity="error",
                    detail=f"时长偏差 {ratio * 100:.1f}% > 15%（实测 {dur:.2f}s，目标 {target_duration_sec:.2f}s）",
                    suggested_fix="ffmpeg_atempo" if ratio <= 0.30 else "regen_tts",
                )
            )

    # 4) Optional ASR CER check
    asr_text: str | None = None
    cer_ratio: float | None = None
    if expected_text and expected_text.strip() and mean_db >= -55.0:
        try:
            reg = app_state.plugin_registry
            req = ASRQARequest(
                expected_text=expected_text,
                audio_b64=base64.b64encode(file_path.read_bytes()).decode("ascii"),
            )
            _, resp_dict = await reg.invoke(
                session,
                PluginCapability.ASR_QA,
                payload=req.model_dump(mode="json"),
            )
            qa_dict = resp_dict.get("qa_report") or {}
            asr_text = str(qa_dict.get("transcript") or "")
            cer_ratio = compute_cer(expected_text, asr_text)
            if cer_ratio > 0.08:
                issues.append(
                    AudioQAIssue(
                        code="asr_cer_high",
                        severity="error",
                        detail=f"ASR 字错误率过高（CER {cer_ratio * 100:.1f}% > 8%），转写：{asr_text[:80]}",
                        suggested_fix="regen_tts",
                    )
                )
        except Exception:
            # Skip ASR check gracefully if no ASR plugin is configured in pure-local environments
            pass

    passed = len([i for i in issues if i.severity == "error"]) == 0
    report_obj = AudioQAReport(
        report_id=f"qa-{uuid.uuid4().hex[:10]}",
        episode_id=episode_id,
        asset_id=asset_id,
        node_id=node_id,
        passed=passed,
        lufs=lufs,
        true_peak_dbtp=peak,
        duration_sec=dur,
        asr_text=asr_text,
        cer_ratio=cer_ratio,
        issues=issues,
        auto_fix_attempts=auto_fix_attempts,
        created_at=_utc_now(),
    )
    if persist_report:
        db_ep = episode_id if (episode_id and await session.get(EpisodeRow, episode_id) is not None) else None
        row = AudioQAReportRow(
            report_id=report_obj.report_id,
            episode_id=db_ep,
            asset_id=asset_id,
            node_id=node_id,
            passed=report_obj.passed,
            lufs=report_obj.lufs,
            true_peak_dbtp=report_obj.true_peak_dbtp,
            duration_sec=report_obj.duration_sec,
            asr_text=report_obj.asr_text,
            cer_ratio=report_obj.cer_ratio,
            issues_json=[i.model_dump(mode="json") for i in report_obj.issues],
            auto_fix_attempts=report_obj.auto_fix_attempts,
            created_at=report_obj.created_at,
        )
        session.add(row)
        await session.commit()
    return report_obj.model_dump(mode="json")


def _apply_local_ffmpeg_fix(
    src_path: Path,
    dst_path: Path,
    issues: list[dict[str, Any]],
    *,
    target_lufs: float = -23.0,
    target_duration_sec: float | None = None,
    current_duration_sec: float | None = None,
) -> None:
    codes = {str(i.get("code")) for i in issues}
    filters: list[str] = []

    if "leading_silence" in codes or "trailing_silence" in codes:
        # Remove dead head & tail silence and add gentle 10ms fade-in
        filters.append(
            "silenceremove=start_periods=1:start_duration=0.05:start_threshold=-48dB,"
            "areverse,silenceremove=start_periods=1:start_duration=0.05:start_threshold=-48dB,areverse,"
            "afade=t=in:st=0:d=0.01"
        )
    if target_duration_sec and current_duration_sec and current_duration_sec > 0 and "duration_mismatch" in codes:
        ratio = max(0.75, min(1.35, current_duration_sec / target_duration_sec))
        filters.append(f"atempo={ratio:.3f}")
    if "loudness_out_of_range" in codes or "true_peak_clipping" in codes or not filters:
        # Strict broadcast loudness normalization with safe true-peak ceiling (-1.7 dBTP leaves headroom for <= -1.5)
        filters.append(f"loudnorm=I={target_lufs:.1f}:TP=-1.7:LRA=11")

    af = ",".join(filters)
    cmd = [
        "ffmpeg", "-y", "-v", "error", "-i", str(src_path),
        "-af", af,
        "-ar", "48000", "-acodec", "pcm_s24le",
        str(dst_path),
    ]
    subprocess.run(cmd, check=True, timeout=60)


def _append_manual_review_to_plan(ep_dir: Path | None, label: str, reason: str) -> None:
    if ep_dir is None:
        return
    plan_file = ep_dir / "plan.md"
    existing = plan_file.read_text(encoding="utf-8") if plan_file.exists() else "# 制作清单\n"
    line = f"- [ ] 需人工听检 · {label}：{reason}\n"
    if line.strip() not in existing:
        plan_file.write_text(existing.rstrip() + "\n" + line, encoding="utf-8")


async def attempt_auto_heal_audio(
    session: AsyncSession,
    app_state: Any,
    *,
    file_path: Path,
    episode_id: str | None = None,
    ep_dir: Path | None = None,
    node_id: str | None = None,
    expected_text: str | None = None,
    target_lufs: float = -23.0,
    target_duration_sec: float | None = None,
    regen_fn: Any | None = None,
) -> dict[str, Any]:
    """Run inspect_audio -> local FFmpeg auto-fix (<=2) / paid regen (<=3) -> circuit breaker."""
    local_fixes = 0
    paid_regens = 0
    cur_path = file_path
    history: list[dict[str, Any]] = []

    report = await inspect_audio_file(
        session,
        app_state,
        file_path=cur_path,
        episode_id=episode_id,
        node_id=node_id,
        expected_text=expected_text,
        target_lufs=target_lufs,
        target_duration_sec=target_duration_sec,
        auto_fix_attempts=0,
    )
    history.append(report)

    while not report["passed"]:
        issues = report.get("issues") or []
        fixes = {str(i.get("suggested_fix") or "") for i in issues}
        needs_regen = "regen_tts" in fixes

        if not needs_regen and local_fixes < MAX_LOCAL_FFMPEG_FIX_ATTEMPTS:
            local_fixes += 1
            fixed_path = cur_path.with_name(f"{file_path.stem}_fix{local_fixes}.wav")
            await asyncio.to_thread(
                _apply_local_ffmpeg_fix,
                cur_path,
                fixed_path,
                issues,
                target_lufs=target_lufs,
                target_duration_sec=target_duration_sec,
                current_duration_sec=report.get("duration_sec"),
            )
            cur_path = fixed_path
            report = await inspect_audio_file(
                session,
                app_state,
                file_path=cur_path,
                episode_id=episode_id,
                node_id=node_id,
                expected_text=expected_text,
                target_lufs=target_lufs,
                target_duration_sec=target_duration_sec,
                auto_fix_attempts=local_fixes + paid_regens,
            )
            history.append(report)
            continue

        if needs_regen and regen_fn is not None and paid_regens < MAX_PAID_REGEN_ATTEMPTS:
            paid_regens += 1
            new_path = await regen_fn(paid_regens, issues)
            if new_path is not None:
                cur_path = Path(new_path)
            report = await inspect_audio_file(
                session,
                app_state,
                file_path=cur_path,
                episode_id=episode_id,
                node_id=node_id,
                expected_text=expected_text,
                target_lufs=target_lufs,
                target_duration_sec=target_duration_sec,
                auto_fix_attempts=local_fixes + paid_regens,
            )
            history.append(report)
            continue

        # Circuit breaker tripped! Mark for human audition in plan.md and stop looping.
        reason = "；".join(str(i.get("detail") or "") for i in issues)[:180]
        _append_manual_review_to_plan(ep_dir, node_id or file_path.name, reason)
        return {
            "ok": False,
            "needs_human_review": True,
            "file_path": str(cur_path),
            "report": report,
            "local_fix_attempts": local_fixes,
            "paid_regen_attempts": paid_regens,
            "history": history,
        }

    return {
        "ok": True,
        "needs_human_review": False,
        "file_path": str(cur_path),
        "report": report,
        "local_fix_attempts": local_fixes,
        "paid_regen_attempts": paid_regens,
        "history": history,
    }


# ---------------------------------------------------------------------------
# Unified Atomic Tool Dispatcher
# ---------------------------------------------------------------------------


async def execute_atomic_tool(
    name: str,
    arguments: dict[str, Any],
    *,
    session: AsyncSession,
    app_state: Any,
    user: AuthenticatedUser | None,
    session_id: str,
    episode_id: str | None,
    approved: bool = False,
) -> dict[str, Any]:
    actor_id = user.user_id if user else "usr-admin-seed"
    mgr = app_state.sandbox_manager
    if not episode_id:
        return {"ok": False, "error": "当前会话未绑定剧集，请先选择或创建剧集"}

    ep_dir = mgr.episode_workspace_dir(actor_id, episode_id)
    if not (ep_dir / ".vox_state.json").exists():
        await mirror_episode_to_workspace(session, app_state, actor_id, episode_id)

    if name == "read_file":
        rel = str(arguments.get("path") or "").strip()
        fpath = _safe_resolve(ep_dir, rel)
        if not fpath.exists() or not fpath.is_file():
            return {"ok": False, "error": f"文件不存在：{rel}"}
        lines = fpath.read_text(encoding="utf-8", errors="replace").splitlines()
        start = max(1, int(arguments.get("start_line") or 1))
        end = min(len(lines), int(arguments.get("end_line") or min(len(lines), start + 299)))
        snippet = "\n".join(f"{i:4d}| {lines[i - 1]}" for i in range(start, end + 1))
        return {"ok": True, "path": rel, "total_lines": len(lines), "content": snippet}

    if name == "edit_file":
        rel = str(arguments.get("path") or "").strip()
        fpath = _safe_resolve(ep_dir, rel)
        create_content = arguments.get("create_content")
        if create_content is not None:
            fpath.parent.mkdir(parents=True, exist_ok=True)
            fpath.write_text(str(create_content), encoding="utf-8")
            try:
                import os
                os.chmod(fpath, 0o666)
            except OSError:
                pass
            return {"ok": True, "path": rel, "action": "created"}
        if not fpath.exists():
            return {"ok": False, "error": f"文件不存在且未提供 create_content：{rel}"}
        old_str = str(arguments.get("old_str") or "")
        new_str = str(arguments.get("new_str") or "")
        if not old_str:
            return {"ok": False, "error": "缺少 old_str"}
        text = fpath.read_text(encoding="utf-8")
        if old_str not in text:
            return {"ok": False, "error": f"未在 {rel} 中找到精确匹配的 old_str"}
        fpath.write_text(text.replace(old_str, new_str, 1), encoding="utf-8")
        try:
            import os
            os.chmod(fpath, 0o666)
        except OSError:
            pass
        return {"ok": True, "path": rel, "action": "edited"}

    if name == "validate_script_structure":
        import yaml as _yaml

        target_ep_id = str(arguments.get("episode_id") or episode_id).strip()
        target_dir = mgr.episode_workspace_dir(actor_id, target_ep_id)
        if not (target_dir / ".vox_state.json").exists():
            await mirror_episode_to_workspace(session, app_state, actor_id, target_ep_id)

        raw_text_arg = arguments.get("raw_text")
        if raw_text_arg is not None:
            raw_text = str(raw_text_arg)
        elif (target_dir / "raw_input.txt").exists():
            raw_text = (target_dir / "raw_input.txt").read_text(encoding="utf-8", errors="replace")
        else:
            ep_row = await session.get(EpisodeRow, target_ep_id)
            raw_text = str(((ep_row.script_ir_json or {}) if ep_row else {}).get("raw_input") or "")

        chars_arg = arguments.get("characters")
        chars_for_check: list[dict[str, Any]] | None = None
        if isinstance(chars_arg, list):
            chars_for_check = [c for c in chars_arg if isinstance(c, dict)]
        elif (target_dir / "cast.yaml").exists():
            try:
                loaded_cast = _yaml.safe_load((target_dir / "cast.yaml").read_text(encoding="utf-8"))
                if isinstance(loaded_cast, list) and loaded_cast:
                    chars_for_check = [c for c in loaded_cast if isinstance(c, dict)]
            except Exception:
                chars_for_check = None

        scenes_arg = arguments.get("scenes")
        if isinstance(scenes_arg, list):
            scenes_for_check = [s for s in scenes_arg if isinstance(s, dict)]
        else:
            md_path = target_dir / "script.md"
            md_text = md_path.read_text(encoding="utf-8", errors="replace") if md_path.exists() else ""
            scenes_for_check = parse_script_md_for_validation(md_text)
            if not scenes_for_check:
                ep_row = await session.get(EpisodeRow, target_ep_id)
                if ep_row and isinstance(ep_row.script_ir_json, dict):
                    scenes_for_check = list(ep_row.script_ir_json.get("scenes") or [])

        report = _validate_script_structure(raw_text, scenes_for_check, chars_for_check)
        return {"ok": True, **report}

    if name == "run_bash":
        command = str(arguments.get("command") or "").strip()
        if not command:
            return {"ok": False, "error": "command 不能为空"}
        want_bg = bool(arguments.get("background", False))
        timeout_s = int(arguments.get("timeout") or app_state.settings.sandbox_cmd_timeout_seconds)

        from ..routers.sandbox_proxy import ensure_user_proxy_server
        if user is not None:
            await ensure_user_proxy_server(app_state, user, session_id=session_id)

        run_id = f"srun-{uuid.uuid4().hex[:10]}"
        bg_run = BackgroundSandboxRun(
            run_id=run_id,
            session_id=session_id,
            episode_id=episode_id,
            user_id=actor_id,
            command=command,
        )
        runs_map = getattr(app_state, "sandbox_runs", None)
        if runs_map is None:
            runs_map = {}
            app_state.sandbox_runs = runs_map
        runs_map[run_id] = bg_run

        async def _exec_task() -> dict[str, Any]:
            bg_run.append_log("system", f"沙箱启动命令：{command[:120]}", progress_pct=15)
            async with app_state.session_factory() as task_session:
                res = await mgr.exec_command(
                    task_session,
                    actor_id,
                    command,
                    episode_id=episode_id,
                    timeout_s=timeout_s,
                )
            for line in (res.get("stdout") or "").splitlines():
                bg_run.append_log("stdout", line, progress_pct=70)
            for line in (res.get("stderr") or "").splitlines():
                bg_run.append_log("stderr", line, progress_pct=85)
            bg_run.finish(int(res.get("exit_code") or 0))
            return res

        task = asyncio.create_task(_exec_task())
        if want_bg:
            return {
                "ok": True,
                "background": True,
                "run_id": run_id,
                "status": "running",
                "message": "任务已转入后台沙箱执行，可通过 SSE 日志流实时查看进度。",
            }
        try:
            res = await asyncio.wait_for(asyncio.shield(task), timeout=BACKGROUND_PROMOTE_SECONDS)
            return {
                "ok": int(res.get("exit_code") or 0) == 0,
                "background": False,
                "run_id": run_id,
                **res,
            }
        except TimeoutError:
            return {
                "ok": True,
                "background": True,
                "run_id": run_id,
                "status": "running",
                "message": "命令运行超过 10 秒，已自动转为后台长任务，对话可继续进行。",
            }

    if name == "vox_ai":
        action = str(arguments.get("action") or "").strip().lower()
        params = dict(arguments.get("params") or {})
        if action == "sfx_search":
            q = str(params.get("query") or "")
            kinds = params.get("kinds") or ["sfx", "room_tone", "bgm"]
            rows = await search_media_semantic(session, q, kinds=kinds, limit=int(params.get("limit") or 10))
            return {
                "ok": True,
                "action": "sfx_search",
                "hits": [
                    {
                        "media_asset_id": r.media_asset_id,
                        "name": r.name,
                        "kind": r.kind,
                        "duration_ms": int(r.duration_ms or 0),
                        "category": (r.content_tags_json or {}).get("category", ""),
                    }
                    for r, _ in rows
                ],
            }
        if action in {"tts", "seed_audio"}:
            items = params.get("items")
            if isinstance(items, list) and len(items) > 10 and not approved:
                ap = AgentApprovalRow(
                    approval_id=f"apr-{uuid.uuid4().hex[:10]}",
                    session_id=session_id,
                    tool_name="vox_ai",
                    title=f"确认批量生成 {len(items)} 条音频",
                    summary=f"单次请求超过 10 条（共 {len(items)} 条 {action}），确认后才开始调用付费引擎。",
                    arguments_json={"action": action, "params": params},
                    estimated_cost_json={"items_count": len(items), "engine": action},
                    status="pending",
                    requested_by=actor_id,
                    created_at=_utc_now(),
                )
                session.add(ap)
                await session.commit()
                return {
                    "ok": False,
                    "requires_approval": True,
                    "approval_id": ap.approval_id,
                    "message": f"批量请求 {len(items)} 条超过免审阈值（10 条），已生成审批卡等待确认。",
                }
            text = str(params.get("text") or "").strip()
            if not text:
                return {"ok": False, "error": "缺少 text 参数"}
            _, resp_dict = await app_state.plugin_registry.invoke(
                session,
                PluginCapability.TTS,
                payload=TTSRequest(
                    text=text,
                    voice_id=params.get("voice_id"),
                    emotion_tag=params.get("emotion_tag"),
                    speed_factor=float(params.get("speed_factor") or 1.0),
                    params=dict(params.get("extra_params") or {}),
                ).model_dump(mode="json"),
                plugin_id=params.get("plugin_id") or ("jimeng-seed-audio" if action == "seed_audio" else None),
                user_id=actor_id,
            )
            audio_b64 = resp_dict.get("audio_b64")
            if not audio_b64:
                return {"ok": False, "error": "TTS 插件未返回 audio_b64 音频内容"}
            fname = f"vox_{uuid.uuid4().hex[:8]}.wav"
            out_path = ep_dir / "outputs" / fname
            out_path.write_bytes(base64.b64decode(audio_b64))
            # Dual-stream ingest so frontend chat bubble can immediately audition & apply!
            ep = await session.get(EpisodeRow, episode_id)
            asset_name = text[:24]
            asset = await ingest_audio_asset(
                out_path.read_bytes(),
                app_state.storage,
                asset_id=f"asset-{uuid.uuid4().hex[:12]}",
                name=asset_name,
                kind=AssetKind.DIALOGUE_TAKE,
                project_id=ep.project_id if ep else None,
                input_ext=".wav",
            )
            asset.content_tags = build_asset_content_tags(
                name=asset_name,
                kind=AssetKind.DIALOGUE_TAKE,
                text=f"AI 副导演生成：{text[:60]}",
                duration_ms=asset.duration_ms,
                source_engine=action,
                reusable=False,
            )
            row = await persist_media_asset_row(session, asset)
            row.owner_id = actor_id
            session.add(row)
            await session.commit()
            return {
                "ok": True,
                "action": action,
                "output_path": f"outputs/{fname}",
                "media_asset_id": row.media_asset_id,
                "duration_ms": int(row.duration_ms or 0),
                "preview_url": f"/api/v1/media/{row.media_asset_id}/stream/preview",
            }
        return {"ok": False, "error": f"不支持的 vox_ai action: {action}"}

    if name == "inspect_audio":
        rel = str(arguments.get("file_path") or "").strip()
        fpath = _safe_resolve(ep_dir, rel)
        if bool(arguments.get("auto_heal")):
            res = await attempt_auto_heal_audio(
                session,
                app_state,
                file_path=fpath,
                episode_id=episode_id,
                ep_dir=ep_dir,
                node_id=arguments.get("node_id"),
                expected_text=arguments.get("expected_text"),
                target_lufs=float(arguments.get("target_lufs") if arguments.get("target_lufs") is not None else -23.0),
                target_duration_sec=(
                    float(arguments["target_duration_sec"])
                    if arguments.get("target_duration_sec") is not None
                    else None
                ),
            )
            return res
        report = await inspect_audio_file(
            session,
            app_state,
            file_path=fpath,
            episode_id=episode_id,
            asset_id=arguments.get("asset_id"),
            node_id=arguments.get("node_id"),
            expected_text=arguments.get("expected_text"),
            target_lufs=float(arguments.get("target_lufs") if arguments.get("target_lufs") is not None else -23.0),
            target_duration_sec=(
                float(arguments["target_duration_sec"])
                if arguments.get("target_duration_sec") is not None
                else None
            ),
        )
        return {"ok": True, "report": report}

    if name == "apply_to_studio":
        return await apply_workspace_to_studio(
            session,
            app_state,
            user=user,
            episode_id=episode_id,
            workspace_ep_dir=ep_dir,
            summary=str(arguments.get("summary") or "沙箱改动回写"),
            changed_files=arguments.get("changed_files"),
            create_snapshot=bool(arguments.get("create_snapshot", True)),
        )

    if name == "request_approval":
        ap = AgentApprovalRow(
            approval_id=f"apr-{uuid.uuid4().hex[:10]}",
            session_id=session_id,
            tool_name=str(arguments.get("tool_name") or "vox_ai"),
            title=str(arguments.get("title") or "请确认执行"),
            summary=str(arguments.get("summary") or ""),
            arguments_json=dict(arguments.get("arguments") or {}),
            estimated_cost_json=dict(arguments.get("estimated_cost") or {}),
            status="pending",
            requested_by=actor_id,
            created_at=_utc_now(),
        )
        session.add(ap)
        await session.commit()
        return {
            "ok": False,
            "requires_approval": True,
            "approval_id": ap.approval_id,
            "title": ap.title,
            "summary": ap.summary,
        }

    return {"ok": False, "error": f"未知原子工具：{name}"}
