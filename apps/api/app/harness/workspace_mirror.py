"""Bidirectional Project-as-Filesystem mirror & 6-step atomic apply engine (VoxStudio v5.0)."""
from __future__ import annotations

import json
import mimetypes
import os
import re
import subprocess
import uuid
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import yaml
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    AssetKind,
    CanvasGraph,
    CanvasNodeType,
    LineTake,
    ScriptIR,
    ScriptLine,
    ScriptScene,
    TimelineJSON,
)
from vox_media_worker import ingest_audio_asset

from ..core.security import AuthenticatedUser, record_audit_log
from ..models.tables import CharacterBibleRow, EpisodeRow, MediaAssetRow
from ..plugins.pipeline import persist_media_asset_row
from ..services.media_tagging import build_asset_content_tags
from .script_validator import validate_script_structure
from .tools import create_episode_snapshot

_SCENE_HDR_RE = re.compile(r"^##\s+(?:\[(?:scene:)?(?P<scene_id>[^\]]+)\]\s*)?(?P<title>.*)$")
_LINE_RE = re.compile(
    r"^-\s+(?:\[(?P<line_id>[^\]]+)\]\s+)?\*\*(?P<speaker>[^*]+)\*\*"
    r"(?:\s*\((?P<emotion>[^)]+)\))?\s*[:：]\s*(?P<text>.*)$"
)
_SFX_COMMENT_RE = re.compile(r"^<!--\s*sfx:\s*(.+?)\s*-->$", re.IGNORECASE)
_BGM_COMMENT_RE = re.compile(r"^<!--\s*bgm:\s*(.+?)\s*-->$", re.IGNORECASE)
_DIRECTIVE_COMMENT_RE = re.compile(r"^<!--\s*directive:\s*(.+?)\s*-->$", re.IGNORECASE)
_AUDIO_REF_RE = re.compile(r"(?:file://)?(?:\./)?outputs/[A-Za-z0-9._/\-]+\.(?:wav|mp3|flac|m4a|ogg|aac)", re.IGNORECASE)


def _utc_now() -> datetime:
    return datetime.now(UTC)


def _default_canvas_dict(ep: EpisodeRow) -> dict[str, Any]:
    if isinstance(ep.canvas_graph_json, dict):
        return ep.canvas_graph_json
    return {"episode_id": ep.episode_id, "nodes": [], "edges": [], "viewport": {"x": 0, "y": 0, "zoom": 1.0}}


def _default_timeline_dict(ep: EpisodeRow) -> dict[str, Any]:
    if isinstance(ep.timeline_json, dict):
        return ep.timeline_json
    return {"episode_id": ep.episode_id, "sample_rate": 48000, "bit_depth": 24, "is_magnetic": True, "tracks": []}


def _default_script_dict(ep: EpisodeRow) -> dict[str, Any]:
    if isinstance(ep.script_ir_json, dict):
        return ep.script_ir_json
    return {"episode_id": ep.episode_id, "characters": [], "scenes": [], "version": 1}


def render_script_md(script_dict: dict[str, Any], char_name_by_id: dict[str, str]) -> str:
    """Serialize ScriptIR deterministically into human+AI editable Markdown."""
    lines: list[str] = [f"# 剧本 · {script_dict.get('episode_id', '')}", ""]
    for sc in script_dict.get("scenes") or []:
        sid = str(sc.get("scene_id") or "")
        title = str(sc.get("title") or sid)
        lines.append(f"## [scene:{sid}] {title}")
        if sc.get("description"):
            lines.append(f"> {sc['description']}")
        for ln in sc.get("lines") or []:
            lid = str(ln.get("line_id") or "")
            cid = str(ln.get("character_id") or "")
            speaker = char_name_by_id.get(cid, cid or "旁白")
            emotion = str(ln.get("emotion_tag") or "neutral")
            text = str(ln.get("text") or "").replace("\n", " ").strip()
            lines.append(f"- [{lid}] **{speaker}** ({emotion}): {text}")
            if ln.get("prompt_directive"):
                lines.append(f"  <!-- directive: {ln['prompt_directive']} -->")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def parse_script_md_for_validation(
    md_text: str,
    char_name_by_id: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Parse `script.md` into scene dicts preserving real human speaker names for structure validation."""
    name_map = char_name_by_id or {}
    scenes: list[dict[str, Any]] = []
    cur_scene: dict[str, Any] | None = None
    for raw in (md_text or "").splitlines():
        sline = raw.strip()
        if not sline or sline.startswith("# "):
            continue
        if sline.startswith("<!--"):
            if cur_scene and cur_scene["lines"]:
                m_sfx = _SFX_COMMENT_RE.match(sline)
                if m_sfx:
                    hints = [h.strip() for h in re.split(r"[,，、;；]", m_sfx.group(1)) if h.strip()]
                    cur_scene["lines"][-1].setdefault("sfx_hints", []).extend(hints)
                    continue
                m_bgm = _BGM_COMMENT_RE.match(sline)
                if m_bgm:
                    cur_scene["lines"][-1]["bgm_mood"] = m_bgm.group(1).strip()
                    continue
                m_dir = _DIRECTIVE_COMMENT_RE.match(sline)
                if m_dir:
                    cur_scene["lines"][-1]["prompt_directive"] = m_dir.group(1).strip()
                    continue
            continue
        sm = _SCENE_HDR_RE.match(sline)
        if sm:
            sid = (sm.group("scene_id") or "").strip() or f"scene-{len(scenes) + 1}"
            title = (sm.group("title") or "").strip() or sid
            cur_scene = {"scene_id": sid, "title": title, "description": "", "lines": []}
            scenes.append(cur_scene)
            continue
        if sline.startswith("> ") and cur_scene is not None:
            cur_scene["description"] = sline[2:].strip()
            continue
        lm = _LINE_RE.match(sline)
        if lm:
            if cur_scene is None:
                cur_scene = {"scene_id": "scene-1", "title": "默认场次", "description": "", "lines": []}
                scenes.append(cur_scene)
            s_idx = len(scenes)
            l_idx = len(cur_scene["lines"]) + 1
            lid = (lm.group("line_id") or "").strip() or f"s{s_idx}-line-{l_idx}"
            raw_sp = lm.group("speaker").strip()
            speaker = name_map.get(raw_sp, raw_sp)
            emotion = (lm.group("emotion") or "neutral").strip()
            text = lm.group("text").strip()
            cur_scene["lines"].append({
                "line_id": lid,
                "speaker": speaker,
                "emotion_tag": emotion,
                "text": text,
                "sfx_hints": [],
                "bgm_mood": None,
            })
    return scenes


def parse_script_md_merge(
    md_text: str,
    base_script_dict: dict[str, Any],
    char_id_by_name: dict[str, str],
) -> tuple[dict[str, Any], list[str]]:
    """Parse edited `script.md` back onto base ScriptIR preserving takes/metadata & validating structure."""
    errors: list[str] = []
    base_scenes = {str(s.get("scene_id")): dict(s) for s in (base_script_dict.get("scenes") or [])}
    base_lines: dict[str, dict[str, Any]] = {}
    for s in base_script_dict.get("scenes") or []:
        for ln in s.get("lines") or []:
            base_lines[str(ln.get("line_id"))] = dict(ln)

    parsed_scenes: list[dict[str, Any]] = []
    cur_scene: dict[str, Any] | None = None

    for raw in md_text.splitlines():
        sline = raw.strip()
        if not sline or sline.startswith("# "):
            continue
        if sline.startswith("<!--"):
            if cur_scene and cur_scene["lines"]:
                m_sfx = _SFX_COMMENT_RE.match(sline)
                if m_sfx:
                    hints = [h.strip() for h in re.split(r"[,，、;；]", m_sfx.group(1)) if h.strip()]
                    cur_scene["lines"][-1]["sfx_hints"] = [
                        *list(cur_scene["lines"][-1].get("sfx_hints") or []),
                        *hints,
                    ]
                    continue
                m_bgm = _BGM_COMMENT_RE.match(sline)
                if m_bgm:
                    cur_scene["lines"][-1]["bgm_mood"] = m_bgm.group(1).strip()
                    continue
                m_dir = _DIRECTIVE_COMMENT_RE.match(sline)
                if m_dir:
                    cur_scene["lines"][-1]["prompt_directive"] = m_dir.group(1).strip()
                    continue
            continue
        sm = _SCENE_HDR_RE.match(sline)
        if sm:
            sid = (sm.group("scene_id") or "").strip() or f"scene-{len(parsed_scenes) + 1}"
            title = (sm.group("title") or "").strip() or sid
            prev = base_scenes.get(sid)
            if prev is not None:
                cur_scene = {**prev, "scene_id": sid, "title": title, "lines": []}
            else:
                cur_scene = {
                    "scene_id": sid,
                    "title": title,
                    "description": "",
                    "lines": [],
                }
            parsed_scenes.append(cur_scene)
            continue
        if sline.startswith("> ") and cur_scene is not None:
            cur_scene["description"] = sline[2:].strip()
            continue
        lm = _LINE_RE.match(sline)
        if lm:
            if cur_scene is None:
                cur_scene = {"scene_id": "scene-1", "title": "默认场次", "description": "", "lines": []}
                parsed_scenes.append(cur_scene)
            s_idx = len(parsed_scenes)
            l_idx = len(cur_scene["lines"]) + 1
            lid = (lm.group("line_id") or "").strip() or f"s{s_idx}-line-{l_idx}"
            speaker = lm.group("speaker").strip()
            emotion = (lm.group("emotion") or "neutral").strip()
            text = lm.group("text").strip()
            prev_ln = base_lines.get(lid)
            char_id = char_id_by_name.get(speaker) or (prev_ln.get("character_id") if prev_ln else speaker)
            if prev_ln is not None:
                cur_scene["lines"].append({
                    **prev_ln,
                    "line_id": lid,
                    "character_id": char_id,
                    "emotion_tag": emotion,
                    "text": text,
                })
            else:
                cur_scene["lines"].append({
                    "line_id": lid,
                    "character_id": char_id,
                    "text": text,
                    "emotion_tag": emotion,
                    "takes": [],
                    "pinyin_overrides": [],
                })

    merged = {
        **base_script_dict,
        "scenes": parsed_scenes if parsed_scenes else (base_script_dict.get("scenes") or []),
    }
    try:
        validated = ScriptIR.model_validate(merged)
        return validated.model_dump(mode="json"), errors
    except ValidationError as exc:
        for err in exc.errors():
            errors.append(f"script.md {'.'.join(str(x) for x in err['loc'])}: {err['msg']}")
        return merged, errors


def _collect_locked_ids(canvas_dict: dict[str, Any], timeline_dict: dict[str, Any]) -> dict[str, list[str]]:
    locked_nodes: set[str] = set()
    nodes = canvas_dict.get("nodes") or []
    locked_groups: set[str] = set()
    for n in nodes:
        if isinstance(n, dict) and n.get("locked"):
            nid = str(n.get("id") or "")
            if nid:
                locked_nodes.add(nid)
            if n.get("type") == CanvasNodeType.SCENE_GROUP_NODE.value and nid:
                locked_groups.add(nid)
    for n in nodes:
        if isinstance(n, dict) and str(n.get("parent_id") or "") in locked_groups:
            nid = str(n.get("id") or "")
            if nid:
                locked_nodes.add(nid)

    locked_tracks: set[str] = set()
    locked_clips: set[str] = set()
    for tr in timeline_dict.get("tracks") or []:
        if not isinstance(tr, dict):
            continue
        tid = str(tr.get("track_id") or "")
        if tr.get("locked") and tid:
            locked_tracks.add(tid)
        for cl in tr.get("clips") or []:
            if isinstance(cl, dict) and (cl.get("locked") or tid in locked_tracks):
                cid = str(cl.get("clip_id") or "")
                if cid:
                    locked_clips.add(cid)

    return {
        "locked_node_ids": sorted(locked_nodes),
        "locked_track_ids": sorted(locked_tracks),
        "locked_clip_ids": sorted(locked_clips),
    }


def _collect_sfx_catalog_index(rows: list[MediaAssetRow]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for r in rows:
        ct = r.content_tags_json or {}
        if r.kind not in {"sfx", "room_tone", "bgm"} and not ct.get("reusable"):
            continue
        out.append({
            "media_asset_id": r.media_asset_id,
            "name": r.name,
            "kind": r.kind,
            "duration_ms": int(r.duration_ms or 0),
            "category": ct.get("category", ""),
            "moods": ct.get("moods", []),
            "scenes": ct.get("scenes", []),
            "keywords": ct.get("keywords", []),
            "summary": ct.get("summary", ""),
        })
    return out


async def mirror_episode_to_workspace(
    session: AsyncSession,
    app_state: Any,
    user_id: str,
    episode_id: str,
) -> Path:
    """Materialize an episode from PostgreSQL onto `/workspace/{episode_id}/`."""
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise ValueError(f"Episode '{episode_id}' not found")

    sbx = app_state.sandbox_manager
    ep_dir: Path = sbx.episode_workspace_dir(user_id, episode_id)

    chars = list(
        (
            await session.execute(
                select(CharacterBibleRow).where(CharacterBibleRow.project_id == ep.project_id)
            )
        ).scalars().all()
    )
    char_name_by_id = {c.character_id: c.name for c in chars}
    cast_payload = [
        {
            "character_id": c.character_id,
            "name": c.name,
            "aliases": list(c.aliases_json or []),
            "voice_asset_id": c.voice_asset_id,
            "preferred_tts_plugin_id": c.preferred_tts_plugin_id,
            "default_params": dict(c.default_params_json or {}),
        }
        for c in chars
    ]

    script_dict = _default_script_dict(ep)
    canvas_dict = _default_canvas_dict(ep)
    timeline_dict = _default_timeline_dict(ep)
    locked = _collect_locked_ids(canvas_dict, timeline_dict)

    state_meta = {
        "project_id": ep.project_id,
        "episode_id": ep.episode_id,
        "base_revision": int(ep.workspace_revision or 1),
        **locked,
        "mirrored_at": _utc_now().isoformat(),
    }
    (ep_dir / ".vox_state.json").write_text(
        json.dumps(state_meta, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (ep_dir / "script.md").write_text(
        render_script_md(script_dict, char_name_by_id),
        encoding="utf-8",
    )
    (ep_dir / "cast.yaml").write_text(
        yaml.safe_dump(cast_payload, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    (ep_dir / "canvas.json").write_text(
        json.dumps(canvas_dict, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    (ep_dir / "timeline.json").write_text(
        json.dumps(timeline_dict, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    plan_text = ep.active_plan_md or (
        f"# 制作清单 · {ep.title}\n\n"
        "- [ ] 剧本定稿与分场校验\n"
        "- [ ] 角色配音与 Take 听检\n"
        "- [ ] 音效/底噪铺轨（可复用 520 音效库）\n"
        "- [ ] 广电响度质检（-23 LUFS / <= -1.5 dBTP）\n"
    )
    (ep_dir / "plan.md").write_text(plan_text, encoding="utf-8")
    raw_input_val = str(script_dict.get("raw_input") or "").strip()
    raw_input_path = ep_dir / "raw_input.txt"
    if raw_input_val and not raw_input_path.exists():
        raw_input_path.write_text(raw_input_val, encoding="utf-8")

    # Write compact searchable index of global reusable SFX / BGM / Room Tone library
    asset_rows = list(
        (
            await session.execute(
                select(MediaAssetRow).where(
                    (MediaAssetRow.project_id.is_(None))
                    | (MediaAssetRow.project_id == ep.project_id)
                )
            )
        ).scalars().all()
    )
    sfx_index = _collect_sfx_catalog_index(asset_rows)
    (ep_dir / "assets" / "sfx_catalog_index.json").write_text(
        json.dumps(sfx_index, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    # Ensure sandbox container UID 10001 can read/edit mirrored files and write outputs/
    for d in (ep_dir, ep_dir / "assets", ep_dir / "outputs"):
        try:
            os.chmod(d, 0o777)
        except OSError:
            pass
    for fpath in (
        ep_dir / ".vox_state.json",
        ep_dir / "script.md",
        ep_dir / "cast.yaml",
        ep_dir / "canvas.json",
        ep_dir / "timeline.json",
        ep_dir / "plan.md",
        ep_dir / "raw_input.txt",
        ep_dir / "assets" / "sfx_catalog_index.json",
    ):
        if fpath.exists():
            try:
                os.chmod(fpath, 0o666)
            except OSError:
                pass
    return ep_dir


def _verify_audio_decodable(path: Path) -> bool:
    if not path.exists() or path.stat().st_size < 16:
        return False
    try:
        r = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "json", str(path)],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if r.returncode != 0:
            return False
        dur = float((json.loads(r.stdout).get("format") or {}).get("duration") or 0)
        return dur > 0
    except Exception:
        return False


def _replace_outputs_refs(obj: Any, mapping: dict[str, str]) -> Any:
    if isinstance(obj, str):
        for rel, aid in mapping.items():
            if obj == rel or obj == f"file://{rel}" or obj == f"./{rel}":
                return aid
        return obj
    if isinstance(obj, list):
        return [_replace_outputs_refs(x, mapping) for x in obj]
    if isinstance(obj, dict):
        return {k: _replace_outputs_refs(v, mapping) for k, v in obj.items()}
    return obj


def _find_outputs_refs(obj: Any) -> set[str]:
    found: set[str] = set()
    if isinstance(obj, str):
        for m in _AUDIO_REF_RE.findall(obj):
            clean = m.removeprefix("file://").removeprefix("./")
            found.add(clean)
    elif isinstance(obj, list):
        for x in obj:
            found |= _find_outputs_refs(x)
    elif isinstance(obj, dict):
        for v in obj.values():
            found |= _find_outputs_refs(v)
    return found


def _node_changed(before: dict[str, Any], after: dict[str, Any]) -> bool:
    return json.dumps(before, sort_keys=True, ensure_ascii=False) != json.dumps(
        after, sort_keys=True, ensure_ascii=False
    )


def _apply_non_destructive_takes(
    old_canvas: dict[str, Any],
    new_canvas: dict[str, Any],
    old_script: dict[str, Any],
    new_script: dict[str, Any],
) -> None:
    """Guarantee existing takes (especially human Take 1) are NEVER removed when AI adds new audio."""
    old_nodes = {str(n.get("id")): n for n in (old_canvas.get("nodes") or []) if isinstance(n, dict)}
    for n in new_canvas.get("nodes") or []:
        if not isinstance(n, dict):
            continue
        nid = str(n.get("id") or "")
        old_n = old_nodes.get(nid)
        if not old_n:
            continue
        old_data = old_n.get("data") or {}
        new_data = n.get("data") or {}
        old_takes = list(old_data.get("takes") or [])
        new_takes = list(new_data.get("takes") or [])
        if old_takes:
            seen_ids = {str(t.get("take_id")) for t in old_takes if isinstance(t, dict)}
            seen_assets = {str(t.get("media_asset_id")) for t in old_takes if isinstance(t, dict)}
            merged = list(old_takes)
            for t in new_takes:
                if isinstance(t, dict) and (
                    str(t.get("take_id")) not in seen_ids
                    and str(t.get("media_asset_id")) not in seen_assets
                ):
                    merged.append(t)
                    seen_ids.add(str(t.get("take_id")))
                    seen_assets.add(str(t.get("media_asset_id")))
            # If AI only swapped top-level media_asset_id without touching takes[]
            new_aid = str(new_data.get("media_asset_id") or "")
            if new_aid and new_aid not in seen_assets:
                take_id = f"take-ai-{uuid.uuid4().hex[:6]}"
                merged.append({
                    "take_id": take_id,
                    "plugin_id": "sandbox-agent",
                    "media_asset_id": new_aid,
                    "duration_ms": int(new_data.get("duration_ms") or 0),
                    "emotion_tag": str(new_data.get("emotion_tag") or "neutral"),
                    "speed_factor": 1.0,
                    "params": {"source": "sandbox_apply"},
                    "created_at": _utc_now().isoformat(),
                })
                new_data["active_take_id"] = take_id
            new_data["takes"] = merged
            n["data"] = new_data

    # Also preserve line takes in ScriptIR
    old_lines: dict[str, dict[str, Any]] = {}
    for s in old_script.get("scenes") or []:
        for ln in s.get("lines") or []:
            old_lines[str(ln.get("line_id"))] = ln
    for s in new_script.get("scenes") or []:
        for ln in s.get("lines") or []:
            old_ln = old_lines.get(str(ln.get("line_id")))
            if not old_ln:
                continue
            old_takes = list(old_ln.get("takes") or [])
            if not old_takes:
                continue
            seen_ids = {str(t.get("take_id")) for t in old_takes if isinstance(t, dict)}
            seen_assets = {str(t.get("media_asset_id")) for t in old_takes if isinstance(t, dict)}
            merged = list(old_takes)
            for t in list(ln.get("takes") or []):
                if isinstance(t, dict) and (
                    str(t.get("take_id")) not in seen_ids
                    and str(t.get("media_asset_id")) not in seen_assets
                ):
                    merged.append(t)
                    seen_ids.add(str(t.get("take_id")))
                    seen_assets.add(str(t.get("media_asset_id")))
            ln["takes"] = merged


async def apply_workspace_to_studio(
    session: AsyncSession,
    app_state: Any,
    *,
    user: AuthenticatedUser | None,
    episode_id: str,
    workspace_ep_dir: Path,
    summary: str,
    changed_files: list[str] | None = None,
    create_snapshot: bool = True,
) -> dict[str, Any]:
    """6-step atomic commit from sandbox workspace back to PostgreSQL + RustFS."""
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        return {"ok": False, "status_code": 404, "validation_errors": [f"Episode '{episode_id}' not found"]}

    state_file = workspace_ep_dir / ".vox_state.json"
    state_meta = json.loads(state_file.read_text(encoding="utf-8")) if state_file.exists() else {}
    base_rev = int(state_meta.get("base_revision", ep.workspace_revision or 1))
    current_rev = int(ep.workspace_revision or 1)

    old_script = _default_script_dict(ep)
    old_canvas = _default_canvas_dict(ep)
    old_timeline = _default_timeline_dict(ep)

    # Load candidate files
    chars = list(
        (
            await session.execute(
                select(CharacterBibleRow).where(CharacterBibleRow.project_id == ep.project_id)
            )
        ).scalars().all()
    )
    char_id_by_name = {c.name: c.character_id for c in chars}
    char_name_by_id = {c.character_id: c.name for c in chars}

    validation_errors: list[str] = []
    new_canvas = old_canvas
    new_timeline = old_timeline
    new_script = old_script
    new_plan_md = ep.active_plan_md

    apply_canvas = changed_files is None or any(
        f.strip().lstrip("./") == "canvas.json" for f in changed_files
    )
    apply_timeline = changed_files is None or any(
        f.strip().lstrip("./") == "timeline.json" for f in changed_files
    )
    apply_plan = changed_files is None or any(
        f.strip().lstrip("./") == "plan.md" for f in changed_files
    )

    canvas_file = workspace_ep_dir / "canvas.json"
    if apply_canvas and canvas_file.exists():
        try:
            new_canvas = json.loads(canvas_file.read_text(encoding="utf-8"))
        except Exception as exc:
            validation_errors.append(f"canvas.json JSON parse error: {exc}")

    timeline_file = workspace_ep_dir / "timeline.json"
    if apply_timeline and timeline_file.exists():
        try:
            new_timeline = json.loads(timeline_file.read_text(encoding="utf-8"))
        except Exception as exc:
            validation_errors.append(f"timeline.json JSON parse error: {exc}")

    # Mandatory script structure validation gate when script.md or cast.yaml is modified
    explicit_script_or_cast = changed_files is not None and any(
        f.strip().lstrip("./") in {"script.md", "cast.yaml"} for f in changed_files
    )
    script_file = workspace_ep_dir / "script.md"
    cast_file = workspace_ep_dir / "cast.yaml"
    raw_input_file = workspace_ep_dir / "raw_input.txt"
    cast_items: list[dict[str, Any]] | None = None
    if cast_file.exists():
        try:
            loaded_cast = yaml.safe_load(cast_file.read_text(encoding="utf-8"))
            if isinstance(loaded_cast, list):
                cast_items = [x for x in loaded_cast if isinstance(x, dict)]
        except Exception as exc:
            if explicit_script_or_cast:
                validation_errors.append(f"cast.yaml YAML parse error: {exc}")

    script_md_text = script_file.read_text(encoding="utf-8") if script_file.exists() else ""
    parsed_val_scenes = (
        parse_script_md_for_validation(script_md_text, char_name_by_id)
        if script_md_text.strip()
        else []
    )
    script_changed_implicitly = False
    if changed_files is None and script_file.exists():
        baseline_md = render_script_md(old_script, char_name_by_id)
        script_changed_implicitly = script_md_text.strip() != baseline_md.strip()
    cast_changed_implicitly = False
    if changed_files is None and cast_items is not None:
        old_names = [c.name for c in chars]
        new_names = [str(c.get("name") or "").strip() for c in cast_items if str(c.get("name") or "").strip()]
        cast_changed_implicitly = bool(new_names) and new_names != old_names

    should_validate_script = explicit_script_or_cast or script_changed_implicitly or cast_changed_implicitly
    if should_validate_script:
        raw_text_for_val = (
            raw_input_file.read_text(encoding="utf-8")
            if raw_input_file.exists()
            else str(old_script.get("raw_input") or "")
        )
        chars_for_val: list[dict[str, Any]] | None = None
        if cast_items is not None and len(cast_items) > 0:
            chars_for_val = cast_items
        val_report = validate_script_structure(raw_text_for_val, parsed_val_scenes, chars_for_val)
        if not val_report["passed"]:
            return {
                "ok": False,
                "status_code": 422,
                "new_revision": current_rev,
                "conflicts": [],
                "locked_violations": [],
                "validation_errors": val_report["errors"],
                "errors": val_report["errors"],
                "warnings": val_report["warnings"],
                "stats": val_report["stats"],
            }

    if script_file.exists() and (should_validate_script or changed_files is None or "script.md" in changed_files):
        new_script, s_errs = parse_script_md_merge(
            script_md_text,
            old_script,
            char_id_by_name,
        )
        validation_errors.extend(s_errs)

    plan_file = workspace_ep_dir / "plan.md"
    if apply_plan and plan_file.exists():
        new_plan_md = plan_file.read_text(encoding="utf-8")

    # Step 2: Optimistic lock conflict check BEFORE modifying DB
    if base_rev != current_rev:
        conflicts = [
            {
                "entity": "episode",
                "episode_id": ep.episode_id,
                "base_revision": base_rev,
                "current_revision": current_rev,
                "detail": f"期间人工已编辑本集（基准 v{base_rev}，当前 DB v{current_rev}），请先重新同步/合并后再提交",
                "human_scenes": [str(s.get("scene_id")) for s in (old_script.get("scenes") or [])],
                "human_tracks": [str(t.get("track_id")) for t in (old_timeline.get("tracks") or [])],
            }
        ]
        return {
            "ok": False,
            "status_code": 409,
            "new_revision": current_rev,
            "conflicts": conflicts,
            "locked_violations": [],
            "validation_errors": [],
        }

    # Step 3: Locked node/track/clip hard-block check
    locked_now = _collect_locked_ids(old_canvas, old_timeline)
    locked_node_ids = set(locked_now["locked_node_ids"]) | set(state_meta.get("locked_node_ids") or [])
    locked_track_ids = set(locked_now["locked_track_ids"]) | set(state_meta.get("locked_track_ids") or [])
    locked_clip_ids = set(locked_now["locked_clip_ids"]) | set(state_meta.get("locked_clip_ids") or [])

    locked_violations: list[dict[str, Any]] = []
    old_nodes_map = {str(n.get("id")): n for n in (old_canvas.get("nodes") or []) if isinstance(n, dict)}
    new_nodes_map = {str(n.get("id")): n for n in (new_canvas.get("nodes") or []) if isinstance(n, dict)}
    for nid in sorted(locked_node_ids):
        if nid not in old_nodes_map:
            continue
        if nid not in new_nodes_map:
            locked_violations.append({"type": "canvas_node", "id": nid, "reason": "尝试删除已锁定画布节点"})
        elif _node_changed(old_nodes_map[nid], new_nodes_map[nid]):
            locked_violations.append({"type": "canvas_node", "id": nid, "reason": "尝试修改已锁定画布节点"})

    old_tracks_map = {str(t.get("track_id")): t for t in (old_timeline.get("tracks") or []) if isinstance(t, dict)}
    new_tracks_map = {str(t.get("track_id")): t for t in (new_timeline.get("tracks") or []) if isinstance(t, dict)}
    for tid in sorted(locked_track_ids):
        if tid not in old_tracks_map:
            continue
        if tid not in new_tracks_map or _node_changed(old_tracks_map[tid], new_tracks_map[tid]):
            locked_violations.append({"type": "timeline_track", "id": tid, "reason": "尝试修改或删除已锁定轨道"})

    old_clips_map: dict[str, dict[str, Any]] = {}
    new_clips_map: dict[str, dict[str, Any]] = {}
    for tr in old_timeline.get("tracks") or []:
        for cl in tr.get("clips") or []:
            if isinstance(cl, dict):
                old_clips_map[str(cl.get("clip_id"))] = cl
    for tr in new_timeline.get("tracks") or []:
        for cl in tr.get("clips") or []:
            if isinstance(cl, dict):
                new_clips_map[str(cl.get("clip_id"))] = cl
    for cid in sorted(locked_clip_ids):
        if cid not in old_clips_map:
            continue
        if cid not in new_clips_map or _node_changed(old_clips_map[cid], new_clips_map[cid]):
            locked_violations.append({"type": "timeline_clip", "id": cid, "reason": "尝试修改或删除已锁定音频块"})

    if locked_violations:
        return {
            "ok": False,
            "status_code": 403,
            "new_revision": current_rev,
            "conflicts": [],
            "locked_violations": locked_violations,
            "validation_errors": [],
        }

    # Step 4: Auto dual-stream audio ingest for any `outputs/...` references
    refs = _find_outputs_refs(new_canvas) | _find_outputs_refs(new_timeline) | _find_outputs_refs(new_script)
    ref_to_asset: dict[str, str] = {}
    created_asset_ids: list[str] = []
    for rel in sorted(refs):
        fpath = (workspace_ep_dir / rel).resolve()
        if not str(fpath).startswith(str(workspace_ep_dir.resolve())):
            validation_errors.append(f"非法音频路径（越界）：{rel}")
            continue
        if not _verify_audio_decodable(fpath):
            validation_errors.append(f"待入库音频不可解码或为空：{rel}")
            continue
        raw_bytes = fpath.read_bytes()
        asset_name = fpath.stem
        asset = await ingest_audio_asset(
            raw_bytes,
            app_state.storage,
            asset_id=f"asset-{uuid.uuid4().hex[:12]}",
            name=asset_name,
            kind=AssetKind.DIALOGUE_TAKE,
            project_id=ep.project_id,
            input_ext=fpath.suffix or ".wav",
        )
        asset.content_tags = build_asset_content_tags(
            name=asset_name,
            kind=AssetKind.DIALOGUE_TAKE,
            text=f"沙箱生成音频：{asset_name}（{summary[:60]}）",
            duration_ms=asset.duration_ms,
            source_engine="sandbox-agent",
            reusable=False,
        )
        row = await persist_media_asset_row(session, asset)
        if user is not None:
            row.owner_id = user.user_id
            session.add(row)
        ref_to_asset[rel] = row.media_asset_id
        created_asset_ids.append(row.media_asset_id)

    if validation_errors:
        return {
            "ok": False,
            "status_code": 422,
            "new_revision": current_rev,
            "conflicts": [],
            "locked_violations": [],
            "validation_errors": validation_errors,
        }

    if ref_to_asset:
        new_canvas = _replace_outputs_refs(new_canvas, ref_to_asset)
        new_timeline = _replace_outputs_refs(new_timeline, ref_to_asset)
        new_script = _replace_outputs_refs(new_script, ref_to_asset)

    # Re-validate Step 1 with Pydantic contracts AFTER replacing outputs/ refs
    if apply_canvas:
        try:
            new_canvas = CanvasGraph.model_validate(new_canvas).model_dump(mode="json")
        except ValidationError as exc:
            for err in exc.errors():
                validation_errors.append(f"canvas.json {'.'.join(str(x) for x in err['loc'])}: {err['msg']}")
    if apply_timeline:
        try:
            new_timeline = TimelineJSON.model_validate(new_timeline).model_dump(mode="json")
        except ValidationError as exc:
            for err in exc.errors():
                validation_errors.append(f"timeline.json {'.'.join(str(x) for x in err['loc'])}: {err['msg']}")
    try:
        new_script = ScriptIR.model_validate(new_script).model_dump(mode="json")
    except ValidationError as exc:
        for err in exc.errors():
            validation_errors.append(f"script.md {'.'.join(str(x) for x in err['loc'])}: {err['msg']}")

    if validation_errors:
        return {
            "ok": False,
            "status_code": 422,
            "new_revision": current_rev,
            "conflicts": [],
            "locked_violations": [],
            "validation_errors": validation_errors,
        }

    # Step 5: Non-destructive take append & pre-apply snapshot
    _apply_non_destructive_takes(old_canvas, new_canvas, old_script, new_script)
    snap_id: str | None = None
    if create_snapshot:
        snap = await create_episode_snapshot(
            session,
            ep,
            label=f"[agent_pre_apply] {summary[:120]}",
            created_by=user.username if user else "sandbox-agent",
        )
        snap_id = snap.snapshot_id

    # Compute changed IDs for live frontend highlighting
    changed_node_ids = sorted(
        nid
        for nid in set(old_nodes_map) | set(new_nodes_map)
        if nid not in old_nodes_map
        or nid not in new_nodes_map
        or _node_changed(old_nodes_map[nid], new_nodes_map[nid])
    )
    changed_clip_ids = sorted(
        cid
        for cid in set(old_clips_map) | set(new_clips_map)
        if cid not in old_clips_map
        or cid not in new_clips_map
        or _node_changed(old_clips_map[cid], new_clips_map[cid])
    )

    # Step 6: Upsert new valid characters from script.md/cast.yaml, atomic DB commit + revision bump
    if should_validate_script and parsed_val_scenes:
        char_by_lower: dict[str, CharacterBibleRow] = {c.name.strip().lower(): c for c in chars}
        for c in chars:
            for al in c.aliases_json or []:
                char_by_lower[str(al).strip().lower()] = c
        # Collect ordered speaker names from cast.yaml + validated scenes
        ordered_names: list[str] = []
        cast_meta_by_name: dict[str, dict[str, Any]] = {}
        for ci in cast_items or []:
            cn = str(ci.get("name") or "").strip()
            if cn:
                cast_meta_by_name[cn.lower()] = ci
                if cn.lower() not in {x.lower() for x in ordered_names}:
                    ordered_names.append(cn)
        for sc in parsed_val_scenes:
            for ln in sc.get("lines") or []:
                sp = str(ln.get("speaker") or "").strip()
                if sp and sp.lower() not in {x.lower() for x in ordered_names}:
                    ordered_names.append(sp)
        for sp in ordered_names:
            lk = sp.lower()
            if lk not in char_by_lower:
                ci = cast_meta_by_name.get(lk) or {}
                new_char = CharacterBibleRow(
                    character_id=str(ci.get("character_id") or f"char-{uuid.uuid4().hex[:10]}"),
                    project_id=ep.project_id,
                    name=sp,
                    aliases_json=list(ci.get("aliases") or []),
                    voice_asset_id=ci.get("voice_asset_id"),
                    preferred_tts_plugin_id=ci.get("preferred_tts_plugin_id"),
                    default_params_json=dict(ci.get("default_params") or {}),
                    created_at=_utc_now(),
                )
                session.add(new_char)
                chars.append(new_char)
                char_by_lower[lk] = new_char
        # Ensure every line in new_script points to a real CharacterBibleRow character_id
        for s_idx, sc in enumerate(new_script.get("scenes") or []):
            v_lines = (
                parsed_val_scenes[s_idx].get("lines") or []
                if s_idx < len(parsed_val_scenes)
                else []
            )
            for l_idx, ln in enumerate(sc.get("lines") or []):
                cur_cid = str(ln.get("character_id") or "")
                sp_name = str(v_lines[l_idx].get("speaker") or "") if l_idx < len(v_lines) else cur_cid
                matched = char_by_lower.get(sp_name.strip().lower()) or char_by_lower.get(cur_cid.strip().lower())
                if matched is not None:
                    ln["character_id"] = matched.character_id
        new_script["characters"] = [
            {
                "character_id": c.character_id,
                "name": c.name,
                "aliases": list(c.aliases_json or []),
                "voice_asset_id": c.voice_asset_id,
                "preferred_tts_plugin_id": c.preferred_tts_plugin_id,
                "default_params": dict(c.default_params_json or {}),
            }
            for c in chars
        ]
        # Preserve raw_input hint for UI awareness
        if old_script.get("raw_input") and not new_script.get("raw_input"):
            new_script["raw_input"] = old_script["raw_input"]

    ep.script_ir_json = new_script
    if apply_canvas:
        ep.canvas_graph_json = new_canvas
    if apply_timeline:
        ep.timeline_json = new_timeline
    if apply_plan:
        ep.active_plan_md = new_plan_md
    ep.version = int(ep.version or 1) + 1
    ep.workspace_revision = current_rev + 1
    ep.updated_at = _utc_now()
    session.add(ep)

    if user is not None:
        record_audit_log(
            session,
            user=user,
            action="sandbox.apply_to_studio",
            resource_type="episode",
            resource_id=ep.episode_id,
            detail={
                "summary": summary[:200],
                "new_revision": ep.workspace_revision,
                "snapshot_id": snap_id,
                "changed_node_ids": changed_node_ids[:50],
                "created_asset_ids": created_asset_ids[:30],
            },
        )
    await session.commit()
    await session.refresh(ep)

    # Auto-assign default sensory voices & initial canvas when a newly split script lands
    if should_validate_script and parsed_val_scenes:
        try:
            from ..routers.script import assign_default_sensory_voices
            await assign_default_sensory_voices(session, ep.project_id)
            if not ((ep.canvas_graph_json or {}).get("nodes")):
                from ..agents.canvas_director_agent import generate_ai_director_canvas
                await generate_ai_director_canvas(
                    session,
                    app_state.plugin_registry,
                    ep.episode_id,
                    preserve_locked=True,
                    auto_bind_assets=True,
                    generation_mode="per_line",
                )
                await session.refresh(ep)
                new_canvas = _default_canvas_dict(ep)
        except Exception:
            pass

    # Sync back `.vox_state.json` & rewritten files so subsequent AI edits see new base_revision & asset_ids
    new_locked = _collect_locked_ids(new_canvas, new_timeline)
    state_meta.update({
        "base_revision": int(ep.workspace_revision),
        **new_locked,
        "last_applied_at": _utc_now().isoformat(),
    })
    state_file.write_text(json.dumps(state_meta, ensure_ascii=False, indent=2), encoding="utf-8")
    (workspace_ep_dir / "canvas.json").write_text(json.dumps(new_canvas, ensure_ascii=False, indent=2), encoding="utf-8")
    (workspace_ep_dir / "timeline.json").write_text(json.dumps(new_timeline, ensure_ascii=False, indent=2), encoding="utf-8")

    return {
        "ok": True,
        "status_code": 200,
        "new_revision": int(ep.workspace_revision),
        "snapshot_id": snap_id,
        "changed_node_ids": changed_node_ids,
        "changed_clip_ids": changed_clip_ids,
        "created_asset_ids": created_asset_ids,
        "conflicts": [],
        "locked_violations": [],
        "validation_errors": [],
        "plan_md": new_plan_md,
    }
