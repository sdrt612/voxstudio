"""Infinite Canvas -> Multitrack Timeline compiler & per-node TTS synthesis service."""
from __future__ import annotations

import re
import uuid
from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    AudioClip,
    AutoDuckingConfig,
    BroadcastPackaging,
    CanvasEdge,
    CanvasGraph,
    CanvasNode,
    CanvasNodeType,
    EffectChainNode,
    EffectTier,
    LineTake,
    LoudnessPreset,
    QAReport,
    ScriptIR,
    ScriptLine,
    ScriptScene,
    TimelineJSON,
    TimelineTrack,
    TrackType,
    TTSRequest,
)

from ..models.tables import CharacterBibleRow, EpisodeRow, MediaAssetRow, ProjectRow, ReviewAnnotationRow
from ..plugins.pipeline import PluginPipelineService


def _utc_now() -> datetime:
    return datetime.now(UTC)


def default_timeline(episode_id: str) -> TimelineJSON:
    return TimelineJSON(
        episode_id=episode_id,
        sample_rate=48000,
        bit_depth=24,
        is_magnetic=True,
        loudness_preset=LoudnessPreset.BROADCAST_EBU,
        tracks=[
            TimelineTrack(track_id="trk-main", name="主对白", track_type=TrackType.DIALOGUE_MAIN),
            TimelineTrack(track_id="trk-overlap", name="抢话叠声", track_type=TrackType.DIALOGUE_OVERLAP),
            TimelineTrack(track_id="trk-sfx", name="锚定音效", track_type=TrackType.SFX_ANCHORED),
            TimelineTrack(
                track_id="trk-bgm",
                name="背景配乐",
                track_type=TrackType.BGM,
                gain_db=-6.0,
                auto_ducking=AutoDuckingConfig(
                    enabled=True,
                    trigger_track_ids=["trk-main", "trk-overlap"],
                    lookahead_ms=120,
                    duck_db=-12.0,
                    attack_ms=80,
                    release_ms=350,
                ),
            ),
            TimelineTrack(
                track_id="trk-roomtone",
                name="环境底噪",
                track_type=TrackType.ROOM_TONE,
                gain_db=-18.0,
            ),
        ],
    )


class CompileCanvasRequest(BaseModel):
    auto_synthesize_missing: bool = False
    sync_review_notes: bool = True
    default_gap_ms: int = Field(default=220, ge=0, le=5000)
    overlap_lead_ms: int = Field(default=300, ge=0, le=5000)
    mode: Literal["replace", "incremental"] = "replace"
    ripple_on_take_change: bool = False
    apply_broadcast_packaging: bool = True


_DIRECTIVE_MARKERS = (
    "不要生成背景配乐",
    "【角色声线锁定】",
    "【情绪基调参考",
    "【场景：",
)
_REF_TOKEN_RE = re.compile(r"\{\{(?:char|res):[^}]+\}\}")
_LINE_SPEAKER_RE = re.compile(r"^([^：:\n（(]{1,18})(?:（[^）]*）|\([^)]*\))?[：:]\s*(.+)$")


def is_prompt_directive_line(line: str) -> bool:
    s = line.strip()
    if not s:
        return True
    if any(m in s for m in _DIRECTIVE_MARKERS):
        return True
    if s.startswith(("（音效：", "(音效:", "【音效：")):
        return True
    return False


def strip_prompt_directive(text: str) -> str:
    """Remove Seed Audio system prompt boilerplate from dialogue text for display and ASR QA."""
    if not text:
        return ""
    raw = text.strip()
    if not any(m in raw for m in _DIRECTIVE_MARKERS) and "{{char:" not in raw:
        return raw
    kept: list[str] = []
    for ln in raw.splitlines():
        if is_prompt_directive_line(ln):
            continue
        cleaned = _REF_TOKEN_RE.sub("", ln).strip()
        m = _LINE_SPEAKER_RE.match(cleaned)
        if m:
            kept.append(f"{m.group(1).strip()}：{m.group(2).strip()}")
        elif cleaned:
            kept.append(cleaned)
    return "\n".join(kept).strip()


def split_prompt_and_dialogue(text: str) -> tuple[str, str]:
    """Return (prompt_directive, pure_dialogue) for legacy mixed strings or pure inputs."""
    raw = (text or "").strip()
    if not raw:
        return "", ""
    if any(m in raw for m in _DIRECTIVE_MARKERS) or "{{char:" in raw:
        return raw, strip_prompt_directive(raw)
    return "", raw


class SynthesizeCanvasNodeRequest(BaseModel):
    node_id: str
    line_id: str | None = None
    character_name: str = "旁白"
    text: str
    prompt_directive: str | None = None
    emotion_tag: str = "neutral"
    tts_plugin_id: str | None = None
    voice_asset_id: str | None = None
    voice_id: str | None = None
    scenario: str | None = None
    model: str | None = None
    params: dict[str, Any] = Field(default_factory=dict)
    run_asr_qa: bool = True


def _fx_node_to_chain_item(fx_n: CanvasNode) -> EffectChainNode:
    fx_tier_raw = str(fx_n.data.get("tier") or EffectTier.WEB_IR_PRESET.value)
    fx_tier = (
        EffectTier(fx_tier_raw)
        if fx_tier_raw in {t.value for t in EffectTier}
        else EffectTier.WEB_IR_PRESET
    )
    return EffectChainNode(
        node_id=f"fx-{fx_n.id}",
        plugin_id=str(fx_n.data.get("plugin_id") or "builtin-ir"),
        effect_name=str(fx_n.data.get("preset") or fx_n.data.get("effect_name") or "hall"),
        tier=fx_tier,
        bypass=bool(fx_n.data.get("bypass", False)),
        parameters=dict(fx_n.data.get("parameters") or {}),
        raw_state_b64=fx_n.data.get("raw_state_b64"),
    )


def collect_fx_chain(
    start_node_id: str,
    node_map: dict[str, CanvasNode],
    edges: list[CanvasEdge],
) -> list[EffectChainNode]:
    """Traverse direct and multi-hop audio_fx_node chains (cycle-safe)."""
    queue: list[str] = []
    visited: set[str] = set()

    for edge in edges:
        if edge.source == start_node_id:
            dst = node_map.get(edge.target)
            if dst and dst.type == CanvasNodeType.AUDIO_FX_NODE and dst.id not in visited:
                visited.add(dst.id)
                queue.append(dst.id)
        elif edge.target == start_node_id:
            src = node_map.get(edge.source)
            if src and src.type == CanvasNodeType.AUDIO_FX_NODE and src.id not in visited:
                visited.add(src.id)
                queue.append(src.id)

    ordered: list[EffectChainNode] = []
    idx = 0
    while idx < len(queue):
        fx_id = queue[idx]
        idx += 1
        fx_n = node_map.get(fx_id)
        if not fx_n:
            continue
        ordered.append(_fx_node_to_chain_item(fx_n))
        for edge in edges:
            if edge.source == fx_id:
                nxt = node_map.get(edge.target)
                if nxt and nxt.type == CanvasNodeType.AUDIO_FX_NODE and nxt.id not in visited:
                    visited.add(nxt.id)
                    queue.append(nxt.id)
    return ordered


def _abs_node_pos(node: CanvasNode, node_map: dict[str, CanvasNode]) -> tuple[float, float]:
    """Compute absolute canvas coordinates resolving parent scene_group_node offsets."""
    x = float(node.position.x)
    y = float(node.position.y)
    cur_parent = node.parent_id
    visited: set[str] = set()
    while cur_parent and cur_parent not in visited:
        visited.add(cur_parent)
        pnode = node_map.get(cur_parent)
        if pnode is None:
            break
        x += float(pnode.position.x)
        y += float(pnode.position.y)
        cur_parent = pnode.parent_id
    return x, y


def topo_sort_take_nodes(
    take_nodes: list[CanvasNode],
    edges: list[CanvasEdge],
    all_node_map: dict[str, CanvasNode] | None = None,
) -> list[CanvasNode]:
    """Order take nodes respecting scene_group_node order, directed edges, and absolute position."""
    if len(take_nodes) <= 1:
        return list(take_nodes)
    node_by_id = {n.id: n for n in take_nodes}
    ref_map = all_node_map or node_by_id

    def sort_key(n: CanvasNode) -> tuple[int, float, float, str]:
        parent = ref_map.get(n.parent_id) if n.parent_id else None
        group_order = round(float(parent.position.x) / 100.0) if parent is not None else 0
        abs_x, abs_y = _abs_node_pos(n, ref_map)
        if parent is not None:
            # Within a scene group, stack strictly top-to-bottom (local y), then left-to-right (local x)
            return (group_order, float(n.position.y), float(n.position.x), n.id)
        return (group_order, round(abs_y / 80.0), abs_x, n.id)

    indeg: dict[str, int] = {n.id: 0 for n in take_nodes}
    adj: dict[str, list[str]] = {n.id: [] for n in take_nodes}

    for edge in edges:
        if edge.source in node_by_id and edge.target in node_by_id and edge.source != edge.target:
            adj[edge.source].append(edge.target)
            indeg[edge.target] += 1

    ready = sorted([nid for nid, d in indeg.items() if d == 0], key=lambda nid: sort_key(node_by_id[nid]))
    result: list[CanvasNode] = []
    seen: set[str] = set()
    while ready:
        cur_id = ready.pop(0)
        if cur_id in seen:
            continue
        seen.add(cur_id)
        result.append(node_by_id[cur_id])
        for nxt in adj[cur_id]:
            indeg[nxt] -= 1
            if indeg[nxt] == 0 and nxt not in seen:
                ready.append(nxt)
                ready.sort(key=lambda nid: sort_key(node_by_id[nid]))

    if len(result) < len(take_nodes):
        rem = sorted([n for n in take_nodes if n.id not in seen], key=sort_key)
        result.extend(rem)
    return result


def ensure_script_line(
    ir: ScriptIR,
    *,
    line_id: str | None,
    character_name: str,
    text: str,
    emotion_tag: str,
) -> ScriptLine:
    if line_id:
        for scene in ir.scenes:
            for line in scene.lines:
                if line.line_id == line_id:
                    return line
    if not ir.scenes:
        ir.scenes.append(ScriptScene(scene_id="scene-1", title="场景一", lines=[]))
    new_line_id = line_id or f"canvas-{uuid.uuid4().hex[:8]}"
    new_line = ScriptLine(
        line_id=new_line_id,
        character_id=f"char-{character_name or 'narrator'}",
        text=text.strip() or "（空白台词）",
        emotion_tag=emotion_tag or "neutral",
    )
    ir.scenes[0].lines.append(new_line)
    return new_line


async def synthesize_node_and_persist(
    session: AsyncSession,
    pipeline: PluginPipelineService,
    ep: EpisodeRow,
    payload: SynthesizeCanvasNodeRequest,
    *,
    storage: Any | None = None,
) -> dict[str, Any]:
    import base64

    text = payload.text.strip()
    if not text and not (payload.prompt_directive or "").strip():
        raise ValueError("台词文本不能为空")

    inferred_directive, pure_dialogue = split_prompt_and_dialogue(text)
    directive = (payload.prompt_directive or "").strip() or inferred_directive
    clean_text = pure_dialogue or text

    ir = (
        ScriptIR.model_validate(ep.script_ir_json)
        if ep.script_ir_json
        else ScriptIR(episode_id=ep.episode_id)
    )
    line = ensure_script_line(
        ir,
        line_id=payload.line_id,
        character_name=payload.character_name,
        text=clean_text,
        emotion_tag=payload.emotion_tag,
    )
    # Never overwrite pure dialogue with model system-prompt boilerplate
    if not directive or not any(m in clean_text for m in _DIRECTIVE_MARKERS):
        line.text = clean_text
    if directive:
        line.prompt_directive = directive
    line.emotion_tag = payload.emotion_tag or line.emotion_tag

    target_node_data: dict[str, Any] = {}
    linked_char_nodes: list[CanvasNode] = []
    if ep.canvas_graph_json:
        graph_preview = CanvasGraph.model_validate(ep.canvas_graph_json)
        node_by_id = {n.id: n for n in graph_preview.nodes}
        tn = node_by_id.get(payload.node_id)
        if tn is not None:
            target_node_data = dict(tn.data or {})
        for edge in graph_preview.edges:
            peer_id = edge.source if edge.target == payload.node_id else edge.target if edge.source == payload.node_id else None
            if peer_id and peer_id in node_by_id and node_by_id[peer_id].type == CanvasNodeType.CHARACTER_VOICE_NODE:
                linked_char_nodes.append(node_by_id[peer_id])

    is_omni_scene = (
        target_node_data.get("generation_mode") == "omni_scene"
        or payload.params.get("mode") == "omni_scene"
        or payload.scenario == "omni-dubbing"
    )
    chosen_plugin = payload.tts_plugin_id or (
        str(target_node_data["preferred_tts_plugin_id"])
        if target_node_data.get("preferred_tts_plugin_id")
        else None
    )

    req_params = dict(payload.params or {})
    if payload.model or target_node_data.get("model"):
        req_params.setdefault("model", str(payload.model or target_node_data.get("model")))
    if payload.scenario or target_node_data.get("scenario"):
        req_params.setdefault("scenario", str(payload.scenario or target_node_data.get("scenario")))
    if is_omni_scene:
        req_params.setdefault("mode", "omni_scene")
        req_params.setdefault("scenario", "omni-dubbing")

    # Auto-attach up to 6 character voice reference audios from RustFS for Seed Audio 1.5
    if (is_omni_scene or chosen_plugin == "jimeng-seed-audio") and storage is not None and "reference_audios" not in req_params:
        ref_audios: list[dict[str, str]] = []
        seen_names: set[str] = set()
        for cn in linked_char_nodes:
            if len(ref_audios) >= 6:
                break
            cname = str(cn.data.get("name") or "").strip()
            vaid = cn.data.get("voice_asset_id")
            if not cname or not vaid or cname in seen_names:
                continue
            asset_row = await session.get(MediaAssetRow, str(vaid))
            if asset_row is None:
                continue
            try:
                key = asset_row.master_s3_key or asset_row.preview_s3_key
                if key:
                    raw_b = await storage.download_bytes(key)
                    ref_audios.append({"name": cname, "audio_b64": base64.b64encode(raw_b).decode("ascii")})
                    seen_names.add(cname)
            except Exception:
                continue
        if ref_audios:
            req_params["reference_audios"] = ref_audios

    linked_voice_id = next(
        (str(cn.data.get("voice_id")).strip() for cn in linked_char_nodes if cn.data.get("voice_id")),
        None,
    )
    resolved_voice_id = payload.voice_id or linked_voice_id or payload.voice_asset_id

    tts_req = TTSRequest(
        text=directive or line.text,
        pinyin_overrides=line.pinyin_overrides,
        voice_id=resolved_voice_id,
        emotion_tag=line.emotion_tag,
        speed_factor=line.speed_factor,
        target_duration_ms=line.target_duration_ms,
        sample_rate=48000,
        params=req_params,
    )
    res = await pipeline.synthesize_with_pipeline(
        session=session,
        tts_request=tts_req,
        plugin_id=chosen_plugin,
        project_id=ep.project_id,
        asset_name=f"{ep.episode_id}_{line.line_id}",
        run_asr_qa=False if is_omni_scene else payload.run_asr_qa,
    )
    asset = res["media_asset"]
    take = LineTake(
        take_id=f"take-{uuid.uuid4().hex[:8]}",
        plugin_id=res["plugin_id"],
        media_asset_id=asset["media_asset_id"],
        duration_ms=int(asset["duration_ms"]),
        emotion_tag=line.emotion_tag,
        speed_factor=line.speed_factor,
        params={"voice_id": payload.voice_asset_id} if payload.voice_asset_id else {},
    )
    line.takes.append(take)
    line.active_take_id = take.take_id
    if res.get("qa_report"):
        line.qa_report = QAReport.model_validate(res["qa_report"])

    if ep.canvas_graph_json:
        graph = CanvasGraph.model_validate(ep.canvas_graph_json)
        for n in graph.nodes:
            if n.id == payload.node_id:
                n.data["line_id"] = line.line_id
                n.data["text"] = line.text
                if directive:
                    n.data["prompt_directive"] = directive
                n.data["emotion_tag"] = line.emotion_tag
                n.data["takes"] = [t.model_dump(mode="json") for t in line.takes]
                n.data["active_take_id"] = line.active_take_id
                n.data["status"] = "ready"
                n.data.pop("error_message", None)
                break
        ep.canvas_graph_json = dict(graph.model_dump(mode="json"))

    ep.script_ir_json = dict(ir.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()

    return {
        "line_id": line.line_id,
        "take": take.model_dump(mode="json"),
        "takes": [t.model_dump(mode="json") for t in line.takes],
        "active_take_id": line.active_take_id,
        "media_asset": asset,
        "plugin_id": res["plugin_id"],
    }


async def compile_canvas_graph(
    session: AsyncSession,
    pipeline: PluginPipelineService,
    ep: EpisodeRow,
    opts: CompileCanvasRequest,
) -> TimelineJSON:
    episode_id = ep.episode_id
    graph = (
        CanvasGraph.model_validate(ep.canvas_graph_json)
        if ep.canvas_graph_json
        else CanvasGraph(episode_id=episode_id)
    )
    ir = (
        ScriptIR.model_validate(ep.script_ir_json)
        if ep.script_ir_json
        else ScriptIR(episode_id=episode_id)
    )
    line_map = {line.line_id: line for scene in ir.scenes for line in scene.lines}
    node_map = {n.id: n for n in graph.nodes}

    char_rows = (
        await session.execute(
            select(CharacterBibleRow).where(CharacterBibleRow.project_id == ep.project_id)
        )
    ).scalars().all()
    char_row_map = {c.character_id: c for c in char_rows}

    char_voice_by_take: dict[str, dict[str, Any]] = {}
    for edge in graph.edges:
        src = node_map.get(edge.source)
        dst = node_map.get(edge.target)
        if not src or not dst:
            continue
        if src.type == CanvasNodeType.CHARACTER_VOICE_NODE and dst.type == CanvasNodeType.TAKE_COMPARE_NODE:
            char_voice_by_take[dst.id] = dict(src.data)
        elif src.type == CanvasNodeType.TAKE_COMPARE_NODE and dst.type == CanvasNodeType.CHARACTER_VOICE_NODE:
            char_voice_by_take[src.id] = dict(dst.data)

    timeline = default_timeline(episode_id)
    tracks_by_type = {t.track_type: t for t in timeline.tracks}

    for sn in [n for n in graph.nodes if n.type == CanvasNodeType.SCRIPT_NODE]:
        script_fx = collect_fx_chain(sn.id, node_map, graph.edges)
        if script_fx:
            tracks_by_type[TrackType.DIALOGUE_MAIN].effect_chain.extend(script_fx)

    take_nodes = topo_sort_take_nodes(
        [
            n
            for n in graph.nodes
            if n.type == CanvasNodeType.TAKE_COMPARE_NODE
            or (n.type == CanvasNodeType.MUSIC_SFX_NODE and bool(n.data.get("is_rundown_slot")))
        ],
        graph.edges,
        all_node_map=node_map,
    )

    compiled_clip_by_node_id: dict[str, AudioClip] = {}
    scene_spans: dict[str, tuple[int, int]] = {}
    cursor_ms = 300
    script_dirty = False
    canvas_dirty = False

    if take_nodes:
        for tn in take_nodes:
            # Handle sequential non-dialogue rundown audio slot nodes directly
            if tn.type == CanvasNodeType.MUSIC_SFX_NODE and bool(tn.data.get("is_rundown_slot")):
                slot_asset_id = tn.data.get("media_asset_id")
                if not slot_asset_id:
                    continue
                slot_tt_raw = str(tn.data.get("track_type") or TrackType.BGM.value)
                slot_tt = (
                    TrackType(slot_tt_raw)
                    if slot_tt_raw in {t.value for t in TrackType}
                    else TrackType.BGM
                )
                slot_dur_ms = max(200, int(tn.data.get("duration_ms") or 5000))
                slot_clip = AudioClip(
                    clip_id=f"clip-slot-{uuid.uuid4().hex[:8]}",
                    media_asset_id=str(slot_asset_id),
                    display_label=str(tn.data.get("label") or tn.data.get("media_name") or "音频环节")[:48],
                    start_ms=cursor_ms,
                    duration_ms=slot_dur_ms,
                    gain_db=max(-24.0, min(12.0, float(tn.data.get("gain_db", 0.0) or 0.0))),
                    pan=max(-1.0, min(1.0, float(tn.data.get("pan", 0.0) or 0.0))),
                    fade_in_ms=40,
                    fade_out_ms=120,
                    effect_chain=collect_fx_chain(tn.id, node_map, graph.edges),
                    source_node_id=tn.id,
                )
                tracks_by_type[slot_tt].clips.append(slot_clip)
                compiled_clip_by_node_id[tn.id] = slot_clip
                if tn.parent_id:
                    c_end = slot_clip.start_ms + slot_clip.duration_ms
                    if tn.parent_id in scene_spans:
                        ps, pe = scene_spans[tn.parent_id]
                        scene_spans[tn.parent_id] = (min(ps, slot_clip.start_ms), max(pe, c_end))
                    else:
                        scene_spans[tn.parent_id] = (slot_clip.start_ms, c_end)
                cursor_ms += slot_dur_ms + opts.default_gap_ms
                continue

            line_id = str(tn.data.get("line_id") or "").strip() or None
            node_text = str(tn.data.get("text") or "").strip()
            node_emotion = str(tn.data.get("emotion_tag") or "neutral")
            takes = list(tn.data.get("takes") or [])
            active_take_id = tn.data.get("active_take_id")

            script_line = line_map.get(line_id) if line_id else None
            is_omni_node = tn.data.get("generation_mode") == "omni_scene"
            if script_line is not None:
                _, clean_node_text = split_prompt_and_dialogue(node_text)
                if not is_omni_node and clean_node_text and clean_node_text != script_line.text:
                    script_line.text = clean_node_text
                    script_dirty = True
                if node_emotion and node_emotion != script_line.emotion_tag:
                    script_line.emotion_tag = node_emotion
                    script_dirty = True
                if not takes and script_line.takes:
                    takes = [t.model_dump(mode="json") for t in script_line.takes]
                    tn.data["takes"] = takes
                    canvas_dirty = True
                if not active_take_id and script_line.active_take_id:
                    active_take_id = script_line.active_take_id
                    tn.data["active_take_id"] = active_take_id
                    canvas_dirty = True
                elif active_take_id and any(t.take_id == active_take_id for t in script_line.takes):
                    if script_line.active_take_id != active_take_id:
                        script_line.active_take_id = str(active_take_id)
                        script_dirty = True

            chosen = next((t for t in takes if t.get("take_id") == active_take_id), None)
            if chosen is None and takes:
                chosen = takes[-1]

            if (chosen is None or not chosen.get("media_asset_id")) and opts.auto_synthesize_missing and node_text:
                voice_bind = char_voice_by_take.get(tn.id, {})
                char_id = str(tn.data.get("character_id") or "")
                char_row = char_row_map.get(char_id)
                tts_plugin_id = (
                    voice_bind.get("preferred_tts_plugin_id")
                    or (char_row.preferred_tts_plugin_id if char_row else None)
                )
                voice_asset_id = (
                    voice_bind.get("voice_asset_id")
                    or (char_row.voice_asset_id if char_row else None)
                )
                target_line = script_line or ensure_script_line(
                    ir,
                    line_id=line_id,
                    character_name=str(tn.data.get("character_name") or "旁白"),
                    text=node_text,
                    emotion_tag=node_emotion,
                )
                line_map[target_line.line_id] = target_line
                line_id = target_line.line_id

                tts_req = TTSRequest(
                    text=node_text,
                    pinyin_overrides=target_line.pinyin_overrides,
                    voice_id=str(voice_asset_id) if voice_asset_id else None,
                    emotion_tag=node_emotion,
                    speed_factor=target_line.speed_factor,
                    target_duration_ms=target_line.target_duration_ms,
                    sample_rate=48000,
                )
                res = await pipeline.synthesize_with_pipeline(
                    session=session,
                    tts_request=tts_req,
                    plugin_id=str(tts_plugin_id) if tts_plugin_id else None,
                    project_id=ep.project_id,
                    asset_name=f"{ep.episode_id}_{line_id}",
                    run_asr_qa=False,
                )
                asset = res["media_asset"]
                new_take = LineTake(
                    take_id=f"take-{uuid.uuid4().hex[:8]}",
                    plugin_id=res["plugin_id"],
                    media_asset_id=asset["media_asset_id"],
                    duration_ms=int(asset["duration_ms"]),
                    emotion_tag=node_emotion,
                    speed_factor=target_line.speed_factor,
                    params={"voice_id": str(voice_asset_id)} if voice_asset_id else {},
                )
                target_line.takes.append(new_take)
                target_line.active_take_id = new_take.take_id
                chosen = new_take.model_dump(mode="json")
                takes.append(chosen)
                tn.data["line_id"] = line_id
                tn.data["takes"] = takes
                tn.data["active_take_id"] = new_take.take_id
                script_dirty = True
                canvas_dirty = True

            if chosen is None or not chosen.get("media_asset_id"):
                continue

            dur_ms = max(200, int(chosen.get("duration_ms") or 1000))
            is_overlap = tn.data.get("track_target") == TrackType.DIALOGUE_OVERLAP.value
            target_track = (
                tracks_by_type[TrackType.DIALOGUE_OVERLAP]
                if is_overlap
                else tracks_by_type[TrackType.DIALOGUE_MAIN]
            )

            if is_overlap:
                parent_clip: AudioClip | None = None
                for edge in graph.edges:
                    if edge.target == tn.id and edge.source in compiled_clip_by_node_id:
                        parent_clip = compiled_clip_by_node_id[edge.source]
                        break
                    if edge.source == tn.id and edge.target in compiled_clip_by_node_id:
                        parent_clip = compiled_clip_by_node_id[edge.target]
                        break
                if parent_clip is not None:
                    start_ms = max(0, parent_clip.start_ms + parent_clip.duration_ms - opts.overlap_lead_ms)
                else:
                    start_ms = max(0, cursor_ms - opts.overlap_lead_ms)
            else:
                start_ms = cursor_ms

            node_gain_db = float(tn.data.get("gain_db", 0.0) or 0.0)
            node_pan = max(-1.0, min(1.0, float(tn.data.get("pan", 0.0) or 0.0)))
            parent_scene_node = node_map.get(tn.parent_id) if tn.parent_id else None
            if is_omni_node:
                sc_title = str((parent_scene_node.data.get("title") if parent_scene_node else "") or "").strip()
                included_ids = tn.data.get("included_line_ids") or []
                cnt = len(included_ids) if isinstance(included_ids, list) else 0
                clip_label = (
                    f"{sc_title}（多角色直出 · {cnt}句）"
                    if sc_title and cnt > 0
                    else (sc_title or strip_prompt_directive(node_text)[:42] or "整场直出")
                )
            else:
                char_label = ""
                if script_line is not None:
                    crow = char_row_map.get(script_line.character_id)
                    char_label = (crow.name if crow else "").strip()
                pure_txt = strip_prompt_directive(script_line.text if script_line else node_text)
                clip_label = (
                    (f"{char_label}：{pure_txt}" if char_label and pure_txt else (pure_txt or char_label))[:48]
                    or None
                )
            clip = AudioClip(
                clip_id=f"clip-{uuid.uuid4().hex[:8]}",
                media_asset_id=str(chosen["media_asset_id"]),
                display_label=clip_label,
                linked_line_id=line_id,
                start_ms=start_ms,
                duration_ms=dur_ms,
                gain_db=max(-24.0, min(12.0, node_gain_db)),
                pan=node_pan,
                fade_in_ms=10,
                fade_out_ms=10,
                effect_chain=collect_fx_chain(tn.id, node_map, graph.edges),
                source_node_id=tn.id,
            )
            target_track.clips.append(clip)
            compiled_clip_by_node_id[tn.id] = clip
            if tn.parent_id:
                c_end = clip.start_ms + clip.duration_ms
                if tn.parent_id in scene_spans:
                    prev_s, prev_e = scene_spans[tn.parent_id]
                    scene_spans[tn.parent_id] = (min(prev_s, clip.start_ms), max(prev_e, c_end))
                else:
                    scene_spans[tn.parent_id] = (clip.start_ms, c_end)
            if not is_overlap:
                cursor_ms += dur_ms + opts.default_gap_ms
    else:
        for scene in ir.scenes:
            for line in scene.lines:
                chosen = next(
                    (t for t in line.takes if t.take_id == line.active_take_id),
                    line.takes[-1] if line.takes else None,
                )
                if chosen is None:
                    continue
                dur_ms = max(200, chosen.duration_ms)
                tracks_by_type[TrackType.DIALOGUE_MAIN].clips.append(
                    AudioClip(
                        clip_id=f"clip-{uuid.uuid4().hex[:8]}",
                        media_asset_id=chosen.media_asset_id,
                        linked_line_id=line.line_id,
                        start_ms=cursor_ms,
                        duration_ms=dur_ms,
                        fade_in_ms=10,
                        fade_out_ms=10,
                    )
                )
                cursor_ms += dur_ms + opts.default_gap_ms

    total_span_ms = max(3000, cursor_ms + 400)
    music_nodes = [
        n
        for n in graph.nodes
        if n.type == CanvasNodeType.MUSIC_SFX_NODE and not bool(n.data.get("is_rundown_slot"))
    ]
    asset_ids = [str(mn.data["media_asset_id"]) for mn in music_nodes if mn.data.get("media_asset_id")]
    asset_dur_map: dict[str, int] = {}
    if asset_ids:
        rows = (
            await session.execute(select(MediaAssetRow).where(MediaAssetRow.media_asset_id.in_(asset_ids)))
        ).scalars().all()
        asset_dur_map = {r.media_asset_id: int(r.duration_ms or 0) for r in rows}

    bgm_seen_asset_ids: set[str] = set()
    track_last_end: dict[TrackType, int] = {}
    for mn in music_nodes:
        asset_id = mn.data.get("media_asset_id")
        if not asset_id:
            continue
        asset_id_str = str(asset_id)
        raw_tt = str(mn.data.get("track_type") or TrackType.BGM.value)
        tt = TrackType(raw_tt) if raw_tt in {t.value for t in TrackType} else TrackType.BGM
        raw_dur = int(mn.data.get("duration_ms") or 0)
        if raw_dur <= 0:
            raw_dur = asset_dur_map.get(asset_id_str) or total_span_ms

        explicit_start = int(mn.data.get("start_ms") or 0)
        linked_take_clip: AudioClip | None = None
        has_take_edge = False
        for edge in graph.edges:
            peer_id = edge.source if edge.target == mn.id else edge.target if edge.source == mn.id else None
            if peer_id:
                peer_node = node_map.get(peer_id)
                if peer_node and peer_node.type == CanvasNodeType.TAKE_COMPARE_NODE:
                    has_take_edge = True
                    if peer_id in compiled_clip_by_node_id:
                        linked_take_clip = compiled_clip_by_node_id[peer_id]
                        break

        if tt == TrackType.SFX_ANCHORED:
            if has_take_edge and linked_take_clip is None:
                # Skip unanchored SFX whose parent dialogue hasn't been synthesized yet (avoid stacking at 0:00)
                continue
            if linked_take_clip is not None:
                start_ms = linked_take_clip.start_ms
                linked_line = linked_take_clip.linked_line_id
            else:
                start_ms = max(0, explicit_start)
                linked_line = None
            dur_ms = raw_dur
        elif tt in {TrackType.BGM, TrackType.ROOM_TONE}:
            span = scene_spans.get(mn.parent_id) if mn.parent_id else None
            if span is not None:
                start_ms = max(span[0], track_last_end.get(tt, 0))
                dur_ms = max(1000, span[1] - start_ms + opts.default_gap_ms)
            elif linked_take_clip is not None and explicit_start == 0:
                start_ms = max(linked_take_clip.start_ms, track_last_end.get(tt, 0))
                dur_ms = max(raw_dur, total_span_ms - start_ms)
            else:
                prev_end = track_last_end.get(tt, 0)
                # Prevent duplicate identical BGM/room_tone clips stacking at 0ms
                if explicit_start == 0 and prev_end > 0 and asset_id_str in bgm_seen_asset_ids:
                    continue
                start_ms = max(explicit_start, prev_end) if explicit_start == 0 else explicit_start
                dur_ms = max(raw_dur, total_span_ms - start_ms)
            if asset_id_str in bgm_seen_asset_ids and explicit_start == 0 and start_ms == 0:
                continue
            bgm_seen_asset_ids.add(asset_id_str)
            track_last_end[tt] = start_ms + max(200, dur_ms)
            linked_line = None
        elif linked_take_clip is not None and explicit_start == 0:
            start_ms = linked_take_clip.start_ms
            linked_line = linked_take_clip.linked_line_id
            dur_ms = raw_dur
        else:
            start_ms = max(0, explicit_start)
            linked_line = None
            dur_ms = raw_dur

        target = tracks_by_type[tt]
        if tt == TrackType.BGM and target.auto_ducking is not None:
            target.auto_ducking.enabled = bool(mn.data.get("auto_ducking", True))

        mn_gain_db = float(mn.data.get("gain_db", 0.0) or 0.0)
        mn_pan = max(-1.0, min(1.0, float(mn.data.get("pan", 0.0) or 0.0)))
        anchor_clip_id = (
            linked_take_clip.clip_id
            if linked_take_clip is not None and tt == TrackType.SFX_ANCHORED
            else None
        )
        m_clip = AudioClip(
            clip_id=f"clip-{uuid.uuid4().hex[:8]}",
            media_asset_id=asset_id_str,
            linked_line_id=linked_line,
            start_ms=start_ms,
            duration_ms=max(200, dur_ms),
            gain_db=max(-24.0, min(12.0, mn_gain_db)),
            pan=mn_pan,
            fade_in_ms=20,
            fade_out_ms=40,
            effect_chain=collect_fx_chain(mn.id, node_map, graph.edges),
            anchor_clip_id=anchor_clip_id,
            source_node_id=mn.id,
        )
        target.clips.append(m_clip)
        compiled_clip_by_node_id[mn.id] = m_clip

    if opts.sync_review_notes:
        for sn in [n for n in graph.nodes if n.type == CanvasNodeType.REVIEW_STICKY_NODE]:
            note_text = str(sn.data.get("note") or "").strip()
            if not note_text:
                continue
            anchor_clip: AudioClip | None = None
            has_peer_take = False
            for edge in graph.edges:
                peer_id = edge.source if edge.target == sn.id else edge.target if edge.source == sn.id else None
                if peer_id:
                    pnode = node_map.get(peer_id)
                    if pnode and pnode.type == CanvasNodeType.TAKE_COMPARE_NODE:
                        has_peer_take = True
                    if peer_id in compiled_clip_by_node_id:
                        anchor_clip = compiled_clip_by_node_id[peer_id]
                        break
            if has_peer_take and anchor_clip is None and compiled_clip_by_node_id:
                continue
            ts_ms = anchor_clip.start_ms if anchor_clip else 0
            linked_line_id = anchor_clip.linked_line_id if anchor_clip else None
            linked_clip_id = anchor_clip.clip_id if anchor_clip else None
            ann_id = f"ann-canvas-{episode_id[:8]}-{sn.id}"[:120]

            existing_ann = await session.get(ReviewAnnotationRow, ann_id)
            if existing_ann is not None:
                existing_ann.timestamp_ms = ts_ms
                existing_ann.linked_line_id = linked_line_id
                existing_ann.linked_clip_id = linked_clip_id
                existing_ann.comment = note_text
                session.add(existing_ann)
            else:
                session.add(
                    ReviewAnnotationRow(
                        annotation_id=ann_id,
                        episode_id=episode_id,
                        reviewer_id="canvas-director",
                        reviewer_name="画布导演便签",
                        stage="draft",
                        timestamp_ms=ts_ms,
                        linked_line_id=linked_line_id,
                        linked_clip_id=linked_clip_id,
                        comment=note_text,
                        status="open",
                        created_at=_utc_now(),
                    )
                )

    # Optionally lay down Radio Program Broadcast Packaging assets (Intro/Outro Jingles, Stingers, Bed Music)
    if opts.apply_broadcast_packaging:
        proj_row = await session.get(ProjectRow, ep.project_id)
        pkg_raw = dict(proj_row.radio_config_json or {}).get("broadcast_packaging") if proj_row else None
        if isinstance(pkg_raw, dict):
            packaging = BroadcastPackaging.model_validate(pkg_raw)
            pkg_ids = [
                x
                for x in (
                    packaging.intro_jingle_asset_id,
                    packaging.outro_jingle_asset_id,
                    packaging.stinger_asset_id,
                    packaging.bed_music_asset_id,
                )
                if x
            ]
            if pkg_ids:
                pkg_dur_map: dict[str, int] = {}
                for pid_asset in set(pkg_ids):
                    arow = await session.get(MediaAssetRow, pid_asset)
                    if arow is not None and arow.duration_ms:
                        pkg_dur_map[pid_asset] = int(arow.duration_ms)

                sfx_track = tracks_by_type[TrackType.SFX_ANCHORED]
                bgm_track = tracks_by_type[TrackType.BGM]
                intro_shift = 0
                if packaging.intro_jingle_asset_id:
                    intro_dur = max(1000, pkg_dur_map.get(packaging.intro_jingle_asset_id, 3000))
                    intro_shift = max(0, intro_dur - 300)
                    # Shift compiled dialogue and anchored clips right so intro jingle leads cleanly
                    if intro_shift > 0:
                        for tr in timeline.tracks:
                            for cl in tr.clips:
                                cl.start_ms += intro_shift
                        scene_spans = {
                            gid: (span[0] + intro_shift, span[1] + intro_shift)
                            for gid, span in scene_spans.items()
                        }
                    sfx_track.clips.insert(
                        0,
                        AudioClip(
                            clip_id=f"clip-pkg-intro-{uuid.uuid4().hex[:6]}",
                            media_asset_id=packaging.intro_jingle_asset_id,
                            display_label="片头 Jingle",
                            start_ms=0,
                            duration_ms=intro_dur,
                            gain_db=-1.0,
                            fade_in_ms=10,
                            fade_out_ms=180,
                            source_node_id="pkg-intro-jingle",
                        ),
                    )

                if packaging.stinger_asset_id and len(scene_spans) > 1:
                    stinger_dur = max(500, pkg_dur_map.get(packaging.stinger_asset_id, 1800))
                    sorted_spans = sorted(scene_spans.values(), key=lambda sp: sp[0])
                    for sp_idx in range(1, len(sorted_spans)):
                        boundary_ms = max(0, sorted_spans[sp_idx][0] - int(stinger_dur * 0.4))
                        sfx_track.clips.append(
                            AudioClip(
                                clip_id=f"clip-pkg-stinger-{sp_idx}",
                                media_asset_id=packaging.stinger_asset_id,
                                display_label=f"转场片花 {sp_idx}",
                                start_ms=boundary_ms,
                                duration_ms=stinger_dur,
                                gain_db=-2.0,
                                fade_in_ms=10,
                                fade_out_ms=120,
                                source_node_id=f"pkg-stinger-{sp_idx}",
                            )
                        )

                dialogue_end_ms = max(
                    [
                        cl.start_ms + cl.duration_ms
                        for tr in (tracks_by_type[TrackType.DIALOGUE_MAIN], tracks_by_type[TrackType.DIALOGUE_OVERLAP])
                        for cl in tr.clips
                    ]
                    or [total_span_ms + intro_shift]
                )

                if packaging.bed_music_asset_id and not bgm_track.clips:
                    bed_dur = max(
                        1000,
                        dialogue_end_ms + 1000,
                        pkg_dur_map.get(packaging.bed_music_asset_id, 0),
                    )
                    bgm_track.clips.append(
                        AudioClip(
                            clip_id=f"clip-pkg-bed-{uuid.uuid4().hex[:6]}",
                            media_asset_id=packaging.bed_music_asset_id,
                            display_label="节目垫乐 Bed",
                            start_ms=0,
                            duration_ms=bed_dur,
                            gain_db=max(-24.0, min(12.0, float(packaging.bed_music_gain_db))),
                            fade_in_ms=250,
                            fade_out_ms=600,
                            source_node_id="pkg-bed-music",
                        )
                    )
                    if bgm_track.auto_ducking is not None:
                        bgm_track.auto_ducking.enabled = bool(packaging.bed_music_auto_ducking)

                if packaging.outro_jingle_asset_id:
                    outro_dur = max(1000, pkg_dur_map.get(packaging.outro_jingle_asset_id, 3000))
                    sfx_track.clips.append(
                        AudioClip(
                            clip_id=f"clip-pkg-outro-{uuid.uuid4().hex[:6]}",
                            media_asset_id=packaging.outro_jingle_asset_id,
                            display_label="片尾 Jingle",
                            start_ms=max(0, dialogue_end_ms - 150),
                            duration_ms=outro_dur,
                            gain_db=-1.0,
                            fade_in_ms=40,
                            fade_out_ms=300,
                            source_node_id="pkg-outro-jingle",
                        )
                    )

    if opts.mode == "incremental" and ep.timeline_json:
        existing_tl = TimelineJSON.model_validate(ep.timeline_json)
        diff_res = compute_canvas_timeline_diff(
            existing_tl,
            timeline,
            ripple_on_take_change=opts.ripple_on_take_change,
        )
        timeline = diff_res["merged_timeline"]

    if script_dirty:
        ep.script_ir_json = dict(ir.model_dump(mode="json"))
    if canvas_dirty:
        ep.canvas_graph_json = dict(graph.model_dump(mode="json"))
    ep.timeline_json = dict(timeline.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    return timeline


def compute_canvas_timeline_diff(
    existing: TimelineJSON,
    compiled: TimelineJSON,
    *,
    ripple_on_take_change: bool = False,
) -> dict[str, Any]:
    """Lossless incremental diff merger preserving manual trims, envelopes, pan, rate & manual clips."""
    merged = existing.model_copy(deep=True)
    merged_tracks_by_type = {t.track_type: t for t in merged.tracks}
    for ct in compiled.tracks:
        if ct.track_type not in merged_tracks_by_type:
            empty = ct.model_copy(deep=True, update={"clips": []})
            merged.tracks.append(empty)
            merged_tracks_by_type[ct.track_type] = empty

    existing_by_source: dict[str, tuple[TimelineTrack, AudioClip]] = {}
    existing_by_line_counts: dict[str, int] = {}
    existing_by_line: dict[str, tuple[TimelineTrack, AudioClip]] = {}
    for tr in merged.tracks:
        for cl in tr.clips:
            if cl.source_node_id:
                existing_by_source[cl.source_node_id] = (tr, cl)
            if cl.linked_line_id:
                existing_by_line_counts[cl.linked_line_id] = existing_by_line_counts.get(cl.linked_line_id, 0) + 1
                existing_by_line[cl.linked_line_id] = (tr, cl)
    unique_line_map = {lid: pair for lid, pair in existing_by_line.items() if existing_by_line_counts.get(lid) == 1}

    added_clips: list[dict[str, Any]] = []
    updated_takes: list[dict[str, Any]] = []
    updated_fx = 0
    preserved_manual_edits = 0
    matched_existing_clip_ids: set[str] = set()
    id_remap: dict[str, str] = {}
    anchor_shift_by_clip_id: dict[str, int] = {}
    ripple_deltas_by_track: dict[str, list[tuple[int, int]]] = {}

    # Preserve manually-placed clips unconditionally
    for tr in merged.tracks:
        for cl in tr.clips:
            if not cl.source_node_id:
                preserved_manual_edits += 1

    # Pass 1: Match existing clips vs newly compiled clips
    new_clips_pending: list[tuple[TrackType, AudioClip]] = []
    for c_track in compiled.tracks:
        for c_clip in c_track.clips:
            match: tuple[TimelineTrack, AudioClip] | None = None
            if c_clip.source_node_id and c_clip.source_node_id in existing_by_source:
                match = existing_by_source[c_clip.source_node_id]
            elif c_clip.linked_line_id and c_clip.linked_line_id in unique_line_map:
                cand = unique_line_map[c_clip.linked_line_id]
                if cand[1].clip_id not in matched_existing_clip_ids:
                    match = cand

            if match is None:
                new_clips_pending.append((c_track.track_type, c_clip))
                continue

            e_track, e_clip = match
            matched_existing_clip_ids.add(e_clip.clip_id)
            id_remap[c_clip.clip_id] = e_clip.clip_id

            # Ensure source_node_id stays linked for future incremental diffs
            if not e_clip.source_node_id and c_clip.source_node_id:
                e_clip.source_node_id = c_clip.source_node_id

            # Count manual edits preserved on matched clip
            manual_flags = (
                e_clip.source_offset_ms != 0,
                bool(e_clip.volume_envelope),
                bool(e_clip.pan_envelope),
                abs(e_clip.pan) > 1e-4,
                abs(e_clip.playback_rate - 1.0) > 1e-3,
                e_clip.gain_db != c_clip.gain_db,
                e_clip.fade_in_ms != c_clip.fade_in_ms or e_clip.fade_out_ms != c_clip.fade_out_ms,
                bool(e_clip.group_id),
                any(not fx.node_id.startswith("fx-") for fx in e_clip.effect_chain),
            )
            preserved_manual_edits += sum(1 for flag in manual_flags if flag)

            # Update media asset when user switched/redrew a Take
            if e_clip.media_asset_id != c_clip.media_asset_id:
                updated_takes.append(
                    {
                        "clip_id": e_clip.clip_id,
                        "source_node_id": e_clip.source_node_id,
                        "old_asset_id": e_clip.media_asset_id,
                        "new_asset_id": c_clip.media_asset_id,
                    }
                )
                old_dur = e_clip.duration_ms
                e_clip.media_asset_id = c_clip.media_asset_id
                if ripple_on_take_change:
                    delta = c_clip.duration_ms - old_dur
                    e_clip.duration_ms = c_clip.duration_ms
                    if delta != 0 and e_track.track_type == TrackType.DIALOGUE_MAIN:
                        ripple_deltas_by_track.setdefault(e_track.track_id, []).append(
                            (e_clip.start_ms + old_dur, delta)
                        )

            # Update only canvas-originated FX nodes (keep user-added rack FX untouched)
            manual_fx = [fx for fx in e_clip.effect_chain if not fx.node_id.startswith("fx-")]
            old_canvas_fx = [fx for fx in e_clip.effect_chain if fx.node_id.startswith("fx-")]
            if [f.model_dump(mode="json") for f in old_canvas_fx] != [
                f.model_dump(mode="json") for f in c_clip.effect_chain
            ]:
                updated_fx += 1
            e_clip.effect_chain = [*c_clip.effect_chain, *manual_fx]

    # Apply ripple shifts on dialogue_main if requested
    if ripple_on_take_change and ripple_deltas_by_track:
        for tr in merged.tracks:
            shifts = ripple_deltas_by_track.get(tr.track_id)
            if not shifts:
                continue
            for cl in tr.clips:
                total_shift = sum(delta for boundary, delta in shifts if cl.start_ms >= boundary - 5)
                if total_shift != 0:
                    cl.start_ms = max(0, cl.start_ms + total_shift)
                    anchor_shift_by_clip_id[cl.clip_id] = total_shift
        for tr in merged.tracks:
            for cl in tr.clips:
                if cl.anchor_clip_id and cl.anchor_clip_id in anchor_shift_by_clip_id:
                    cl.start_ms = max(0, cl.start_ms + anchor_shift_by_clip_id[cl.anchor_clip_id])

    # Remove stale canvas-originated clips (never drop manually added timeline clips)
    removed_clips = 0
    for tr in merged.tracks:
        kept: list[AudioClip] = []
        for cl in tr.clips:
            if cl.source_node_id and cl.clip_id not in matched_existing_clip_ids:
                removed_clips += 1
                continue
            kept.append(cl)
        tr.clips = kept

    # Pass 2: Append brand-new canvas clips
    clip_pos_lookup = {cl.clip_id: cl for tr in merged.tracks for cl in tr.clips}
    for tt, c_clip in new_clips_pending:
        target_track = merged_tracks_by_type[tt]
        new_cl = c_clip.model_copy(deep=True)
        if new_cl.anchor_clip_id and new_cl.anchor_clip_id in id_remap:
            mapped_anchor_id = id_remap[new_cl.anchor_clip_id]
            new_cl.anchor_clip_id = mapped_anchor_id
            anchor_clip = clip_pos_lookup.get(mapped_anchor_id)
            if anchor_clip is not None:
                new_cl.start_ms = anchor_clip.start_ms
        elif target_track.clips and tt not in {TrackType.BGM, TrackType.ROOM_TONE}:
            tail = max(c.start_ms + c.duration_ms for c in target_track.clips)
            new_cl.start_ms = max(new_cl.start_ms, tail + 180)
        target_track.clips.append(new_cl)
        target_track.clips.sort(key=lambda c: c.start_ms)
        clip_pos_lookup[new_cl.clip_id] = new_cl
        added_clips.append(
            {
                "clip_id": new_cl.clip_id,
                "source_node_id": new_cl.source_node_id,
                "track_type": tt.value,
                "start_ms": new_cl.start_ms,
            }
        )

    summary_lines: list[str] = []
    if updated_takes:
        summary_lines.append(f"替换 {len(updated_takes)} 句新抽卡 Take")
    if added_clips:
        summary_lines.append(f"新增 {len(added_clips)} 条音频/音效片段")
    if updated_fx:
        summary_lines.append(f"更新 {updated_fx} 处画布 FX 链")
    if removed_clips:
        summary_lines.append(f"移除 {removed_clips} 条已删除画布节点对应片段")
    summary_lines.append(f"保留时间轴 {preserved_manual_edits} 处手动裁剪、包络与素材")

    return {
        "merged_timeline": merged,
        "diff": {
            "added_clips": added_clips,
            "updated_takes": updated_takes,
            "updated_fx": updated_fx,
            "removed_clips": removed_clips,
            "preserved_manual_edits": preserved_manual_edits,
            "summary_lines": summary_lines,
        },
    }


async def sync_single_node_to_timeline(
    session: AsyncSession,
    ep: EpisodeRow,
    node_id: str,
    *,
    preserve_trim: bool = True,
    ripple_following: bool = False,
) -> dict[str, Any]:
    """Hot-update a single canvas node's active Take / FX / pan onto the existing timeline."""
    if not ep.canvas_graph_json or not ep.timeline_json:
        raise ValueError("画布或时间轴尚未初始化，请先推送入轨")

    graph = CanvasGraph.model_validate(ep.canvas_graph_json)
    node_map = {n.id: n for n in graph.nodes}
    node = node_map.get(node_id)
    if node is None:
        raise KeyError(f"Canvas node '{node_id}' not found")

    timeline = TimelineJSON.model_validate(ep.timeline_json)
    new_asset_id: str | None = None
    new_dur_ms: int | None = None
    line_id = str(node.data.get("line_id") or "") or None

    if node.type == CanvasNodeType.TAKE_COMPARE_NODE:
        takes = list(node.data.get("takes") or [])
        active_id = node.data.get("active_take_id")
        chosen = next((t for t in takes if t.get("take_id") == active_id), takes[-1] if takes else None)
        if not chosen or not chosen.get("media_asset_id"):
            raise ValueError("该节点尚未合成有效 Take")
        new_asset_id = str(chosen["media_asset_id"])
        new_dur_ms = max(200, int(chosen.get("duration_ms") or 1000))
    elif node.type == CanvasNodeType.MUSIC_SFX_NODE:
        if not node.data.get("media_asset_id"):
            raise ValueError("该配乐/音效节点尚未绑定素材")
        new_asset_id = str(node.data["media_asset_id"])
        new_dur_ms = int(node.data.get("duration_ms") or 0) or None
    else:
        raise ValueError(f"Node type '{node.type.value}' does not carry timeline audio")

    fx_chain = collect_fx_chain(node.id, node_map, graph.edges)
    updated_clip_ids: list[str] = []
    shift_events: list[tuple[str, int, int, str]] = []

    for tr in timeline.tracks:
        for cl in tr.clips:
            matched = cl.source_node_id == node_id or (line_id and cl.linked_line_id == line_id and not cl.source_node_id)
            if not matched:
                continue
            cl.source_node_id = node_id
            old_dur = cl.duration_ms
            cl.media_asset_id = new_asset_id
            manual_fx = [f for f in cl.effect_chain if not f.node_id.startswith("fx-")]
            cl.effect_chain = [*fx_chain, *manual_fx]
            if not preserve_trim and new_dur_ms is not None:
                cl.duration_ms = new_dur_ms
                delta = new_dur_ms - old_dur
                if delta != 0 and ripple_following and tr.track_type == TrackType.DIALOGUE_MAIN:
                    shift_events.append((tr.track_id, cl.start_ms + old_dur, delta, cl.clip_id))
            updated_clip_ids.append(cl.clip_id)

    if not updated_clip_ids:
        raise LookupError("时间轴上未找到与该画布节点对应的片段，请先执行增量同步")

    if shift_events:
        anchor_shifts: dict[str, int] = {}
        for tr_id, boundary, delta, _ in shift_events:
            for tr in timeline.tracks:
                if tr.track_id != tr_id:
                    continue
                for cl in tr.clips:
                    if cl.start_ms >= boundary - 5:
                        cl.start_ms = max(0, cl.start_ms + delta)
                        anchor_shifts[cl.clip_id] = anchor_shifts.get(cl.clip_id, 0) + delta
        for tr in timeline.tracks:
            for cl in tr.clips:
                if cl.anchor_clip_id and cl.anchor_clip_id in anchor_shifts:
                    cl.start_ms = max(0, cl.start_ms + anchor_shifts[cl.anchor_clip_id])

    ep.timeline_json = dict(timeline.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    return {"updated_clip_ids": updated_clip_ids, "timeline": timeline.model_dump(mode="json")}
