from __future__ import annotations

import asyncio
import base64
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    AutoDuckingConfig,
    AudioClip,
    CanvasEdge,
    CanvasGraph,
    CanvasNode,
    CanvasNodeType,
    EffectChainNode,
    EffectTier,
    LineTake,
    LoudnessPreset,
    PluginCapability,
    QAReport,
    ScriptIR,
    ScriptLine,
    ScriptScene,
    TimelineJSON,
    TimelineTrack,
    TrackType,
    TTSRequest,
    XYPosition,
)
from vox_media_worker import (
    apply_zero_crossing_fades,
    process_pedalboard_node,
    read_wav_float32,
    resample_audio,
    transcode_preview_opus,
    write_wav_pcm24,
)

from ..core.database import yield_session
from ..models.tables import (
    CharacterBibleRow,
    EffectPresetRow,
    EpisodeRow,
    MediaAssetRow,
    ReviewAnnotationRow,
)
from ..plugins.pipeline import PluginPipelineService, pull_audio_bytes
from ..plugins.registry import PluginRegistryService
from ..services.storage import StorageBackend

router = APIRouter(tags=["workspace"])


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage


def get_registry(request: Request) -> PluginRegistryService:
    return request.app.state.plugin_registry


def get_pipeline(request: Request) -> PluginPipelineService:
    return request.app.state.plugin_pipeline


def _default_timeline(episode_id: str) -> TimelineJSON:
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


async def _get_episode_or_404(session: AsyncSession, episode_id: str) -> EpisodeRow:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    return ep


# ---------------------------------------------------------------------------
# Canvas Endpoints
# ---------------------------------------------------------------------------

@router.get("/api/v1/episodes/{episode_id}/canvas", response_model=CanvasGraph)
async def get_canvas(
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> CanvasGraph:
    ep = await _get_episode_or_404(session, episode_id)
    if ep.canvas_graph_json:
        return CanvasGraph.model_validate(ep.canvas_graph_json)
    return CanvasGraph(episode_id=episode_id)


@router.put("/api/v1/episodes/{episode_id}/canvas", response_model=CanvasGraph)
async def save_canvas(
    episode_id: str,
    payload: CanvasGraph,
    session: AsyncSession = Depends(get_db_session),
) -> CanvasGraph:
    ep = await _get_episode_or_404(session, episode_id)
    graph = payload.model_copy(update={"episode_id": episode_id})
    ep.canvas_graph_json = dict(graph.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    return graph


@router.post("/api/v1/episodes/{episode_id}/canvas/seed-from-script", response_model=CanvasGraph)
async def seed_canvas_from_script(
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> CanvasGraph:
    ep = await _get_episode_or_404(session, episode_id)
    ir = (
        ScriptIR.model_validate(ep.script_ir_json)
        if ep.script_ir_json
        else ScriptIR(episode_id=episode_id)
    )
    stmt = (
        select(CharacterBibleRow)
        .where(CharacterBibleRow.project_id == ep.project_id)
        .order_by(CharacterBibleRow.created_at.asc())
    )
    char_rows = (await session.execute(stmt)).scalars().all()
    char_map = {c.character_id: c.name for c in char_rows}
    for ch in ir.characters:
        char_map.setdefault(ch.character_id, ch.name)

    nodes: list[CanvasNode] = []
    edges: list[CanvasEdge] = []

    script_node_id = "node-script-1"
    nodes.append(
        CanvasNode(
            id=script_node_id,
            type=CanvasNodeType.SCRIPT_NODE,
            position=XYPosition(x=40, y=40),
            data={
                "title": ep.title,
                "scene_count": len(ir.scenes),
                "line_count": sum(len(s.lines) for s in ir.scenes),
            },
        )
    )

    for idx, ch in enumerate(char_rows):
        cid = f"node-char-{ch.character_id}"
        nodes.append(
            CanvasNode(
                id=cid,
                type=CanvasNodeType.CHARACTER_VOICE_NODE,
                position=XYPosition(x=40, y=200 + idx * 190),
                data={
                    "character_id": ch.character_id,
                    "name": ch.name,
                    "voice_asset_id": ch.voice_asset_id,
                    "preferred_tts_plugin_id": ch.preferred_tts_plugin_id or "mock-tts",
                },
            )
        )

    fx_node_id = "node-fx-hall"
    nodes.append(
        CanvasNode(
            id=fx_node_id,
            type=CanvasNodeType.AUDIO_FX_NODE,
            position=XYPosition(x=820, y=120),
            data={
                "label": "大厅混响预设",
                "preset": "hall",
                "tier": EffectTier.WEB_IR_PRESET.value,
                "plugin_id": "builtin-ir",
                "parameters": {"wet_dry_mix": 0.35, "gain_db": 0.0},
            },
        )
    )

    row_y = 40
    first_take_id: str | None = None
    for scene in ir.scenes:
        for line in scene.lines:
            nid = f"node-take-{line.line_id}"
            if first_take_id is None:
                first_take_id = nid
            nodes.append(
                CanvasNode(
                    id=nid,
                    type=CanvasNodeType.TAKE_COMPARE_NODE,
                    position=XYPosition(x=390, y=row_y),
                    data={
                        "line_id": line.line_id,
                        "character_id": line.character_id,
                        "character_name": char_map.get(line.character_id, "旁白"),
                        "text": line.text,
                        "emotion_tag": line.emotion_tag,
                        "active_take_id": line.active_take_id,
                        "takes": [t.model_dump(mode="json") for t in line.takes],
                        "track_target": "dialogue_main",
                    },
                )
            )
            edges.append(
                CanvasEdge(
                    id=f"e-{script_node_id}-{nid}",
                    source=script_node_id,
                    target=nid,
                    animated=False,
                )
            )
            char_nid = f"node-char-{line.character_id}"
            if any(n.id == char_nid for n in nodes):
                edges.append(
                    CanvasEdge(
                        id=f"e-{char_nid}-{nid}",
                        source=char_nid,
                        target=nid,
                        label="音色",
                        animated=True,
                    )
                )
            row_y += 260

    if first_take_id:
        edges.append(
            CanvasEdge(
                id=f"e-{first_take_id}-{fx_node_id}",
                source=first_take_id,
                target=fx_node_id,
                label="FX",
                animated=True,
            )
        )

    bgm_stmt = (
        select(MediaAssetRow)
        .where(MediaAssetRow.kind == "bgm")
        .order_by(MediaAssetRow.created_at.desc())
        .limit(1)
    )
    latest_bgm = (await session.execute(bgm_stmt)).scalars().first()
    nodes.append(
        CanvasNode(
            id="node-music-bgm",
            type=CanvasNodeType.MUSIC_SFX_NODE,
            position=XYPosition(x=820, y=340),
            data={
                "label": "BGM / SFX 素材节点",
                "track_type": TrackType.BGM.value,
                "media_asset_id": latest_bgm.media_asset_id if latest_bgm else None,
                "media_name": latest_bgm.name if latest_bgm else "未选择素材",
                "auto_ducking": True,
                "gain_db": 0.0,
                "duration_ms": latest_bgm.duration_ms if latest_bgm and latest_bgm.duration_ms > 0 else 5000,
            },
        )
    )
    nodes.append(
        CanvasNode(
            id="node-sticky-1",
            type=CanvasNodeType.REVIEW_STICKY_NODE,
            position=XYPosition(x=820, y=540),
            data={
                "note": "导演提示：试听多 Take 时可开启「盲听模式」隐藏插件名，选定后一键编译推送入轨。",
            },
        )
    )

    graph = CanvasGraph(episode_id=episode_id, nodes=nodes, edges=edges)
    ep.canvas_graph_json = dict(graph.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    return graph


class CompileCanvasRequest(BaseModel):
    auto_synthesize_missing: bool = False
    sync_review_notes: bool = True
    default_gap_ms: int = Field(default=220, ge=0, le=5000)
    overlap_lead_ms: int = Field(default=300, ge=0, le=5000)


class SynthesizeCanvasNodeRequest(BaseModel):
    node_id: str
    line_id: str | None = None
    character_name: str = "旁白"
    text: str
    emotion_tag: str = "neutral"
    tts_plugin_id: str | None = None
    voice_asset_id: str | None = None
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


def _collect_fx_chain(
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


def _topo_sort_take_nodes(
    take_nodes: list[CanvasNode],
    edges: list[CanvasEdge],
) -> list[CanvasNode]:
    """Order take nodes respecting directed take->take edges with (row, x) tie-breaking."""
    if len(take_nodes) <= 1:
        return list(take_nodes)
    node_by_id = {n.id: n for n in take_nodes}
    sort_key = lambda n: (round(n.position.y / 80), n.position.x, n.id)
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

    # Append any nodes involved in cycles using deterministic layout order
    if len(result) < len(take_nodes):
        rem = sorted([n for n in take_nodes if n.id not in seen], key=sort_key)
        result.extend(rem)
    return result


def _ensure_script_line(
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


@router.post("/api/v1/episodes/{episode_id}/canvas/synthesize-node")
async def synthesize_canvas_node(
    episode_id: str,
    payload: SynthesizeCanvasNodeRequest,
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
) -> dict[str, Any]:
    """Synthesize any canvas take_compare_node (including manually added custom nodes)."""
    ep = await _get_episode_or_404(session, episode_id)
    text = payload.text.strip()
    if not text:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="台词文本不能为空")

    ir = (
        ScriptIR.model_validate(ep.script_ir_json)
        if ep.script_ir_json
        else ScriptIR(episode_id=episode_id)
    )
    line = _ensure_script_line(
        ir,
        line_id=payload.line_id,
        character_name=payload.character_name,
        text=text,
        emotion_tag=payload.emotion_tag,
    )
    line.text = text
    line.emotion_tag = payload.emotion_tag or line.emotion_tag

    tts_req = TTSRequest(
        text=line.text,
        pinyin_overrides=line.pinyin_overrides,
        voice_id=payload.voice_asset_id,
        emotion_tag=line.emotion_tag,
        speed_factor=line.speed_factor,
        target_duration_ms=line.target_duration_ms,
        sample_rate=48000,
    )
    res = await pipeline.synthesize_with_pipeline(
        session=session,
        tts_request=tts_req,
        plugin_id=payload.tts_plugin_id,
        project_id=ep.project_id,
        asset_name=f"{ep.episode_id}_{line.line_id}",
        run_asr_qa=payload.run_asr_qa,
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

    # Also update matching node in saved canvas_graph_json if present
    if ep.canvas_graph_json:
        graph = CanvasGraph.model_validate(ep.canvas_graph_json)
        for n in graph.nodes:
            if n.id == payload.node_id:
                n.data["line_id"] = line.line_id
                n.data["text"] = line.text
                n.data["emotion_tag"] = line.emotion_tag
                n.data["takes"] = [t.model_dump(mode="json") for t in line.takes]
                n.data["active_take_id"] = line.active_take_id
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


@router.post("/api/v1/episodes/{episode_id}/canvas/compile", response_model=TimelineJSON)
async def compile_canvas_to_timeline(
    episode_id: str,
    payload: CompileCanvasRequest | None = Body(default=None),
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
) -> TimelineJSON:
    """Compile CanvasGraph + ScriptIR completely into a broadcast-ready 5-track TimelineJSON."""
    opts = payload or CompileCanvasRequest()
    ep = await _get_episode_or_404(session, episode_id)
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

    # Load project character bibles for TTS/voice defaults during auto-synthesis
    char_rows = (
        await session.execute(
            select(CharacterBibleRow).where(CharacterBibleRow.project_id == ep.project_id)
        )
    ).scalars().all()
    char_row_map = {c.character_id: c for c in char_rows}

    # Map character_voice_node bindings connected to each take_compare_node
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

    timeline = _default_timeline(episode_id)
    tracks_by_type = {t.track_type: t for t in timeline.tracks}

    # Track-level FX connected directly to script_node(s)
    for sn in [n for n in graph.nodes if n.type == CanvasNodeType.SCRIPT_NODE]:
        script_fx = _collect_fx_chain(sn.id, node_map, graph.edges)
        if script_fx:
            tracks_by_type[TrackType.DIALOGUE_MAIN].effect_chain.extend(script_fx)

    take_nodes = _topo_sort_take_nodes(
        [n for n in graph.nodes if n.type == CanvasNodeType.TAKE_COMPARE_NODE],
        graph.edges,
    )

    compiled_clip_by_node_id: dict[str, AudioClip] = {}
    cursor_ms = 300
    script_dirty = False
    canvas_dirty = False

    if take_nodes:
        for tn in take_nodes:
            line_id = str(tn.data.get("line_id") or "").strip() or None
            node_text = str(tn.data.get("text") or "").strip()
            node_emotion = str(tn.data.get("emotion_tag") or "neutral")
            takes = list(tn.data.get("takes") or [])
            active_take_id = tn.data.get("active_take_id")

            # Sync canvas edits & ScriptIR takes bidirectionally
            script_line = line_map.get(line_id) if line_id else None
            if script_line is not None:
                if node_text and node_text != script_line.text:
                    script_line.text = node_text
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

            # Auto-synthesize missing dialogue node if requested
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
                target_line = script_line or _ensure_script_line(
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
                # If connected to a compiled dialogue_main node, overlap against its tail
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
            clip = AudioClip(
                clip_id=f"clip-{uuid.uuid4().hex[:8]}",
                media_asset_id=str(chosen["media_asset_id"]),
                linked_line_id=line_id,
                start_ms=start_ms,
                duration_ms=dur_ms,
                gain_db=max(-24.0, min(12.0, node_gain_db)),
                fade_in_ms=10,
                fade_out_ms=10,
                effect_chain=_collect_fx_chain(tn.id, node_map, graph.edges),
            )
            target_track.clips.append(clip)
            compiled_clip_by_node_id[tn.id] = clip
            if not is_overlap:
                cursor_ms += dur_ms + opts.default_gap_ms
    else:
        # Fallback: compile straight from ScriptIR active takes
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
    music_nodes = [n for n in graph.nodes if n.type == CanvasNodeType.MUSIC_SFX_NODE]
    asset_ids = [str(mn.data["media_asset_id"]) for mn in music_nodes if mn.data.get("media_asset_id")]
    asset_dur_map: dict[str, int] = {}
    if asset_ids:
        rows = (
            await session.execute(select(MediaAssetRow).where(MediaAssetRow.media_asset_id.in_(asset_ids)))
        ).scalars().all()
        asset_dur_map = {r.media_asset_id: int(r.duration_ms or 0) for r in rows}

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
        dur_ms = max(raw_dur, total_span_ms) if tt in {TrackType.BGM, TrackType.ROOM_TONE} else raw_dur

        # Edge-anchored timing: anchor to linked take_compare_node when connected
        explicit_start = int(mn.data.get("start_ms") or 0)
        linked_take_clip: AudioClip | None = None
        for edge in graph.edges:
            peer_id = edge.source if edge.target == mn.id else edge.target if edge.source == mn.id else None
            if peer_id and peer_id in compiled_clip_by_node_id:
                peer_node = node_map.get(peer_id)
                if peer_node and peer_node.type == CanvasNodeType.TAKE_COMPARE_NODE:
                    linked_take_clip = compiled_clip_by_node_id[peer_id]
                    break

        if linked_take_clip is not None and (tt == TrackType.SFX_ANCHORED or explicit_start == 0):
            start_ms = linked_take_clip.start_ms
            linked_line = linked_take_clip.linked_line_id
        else:
            start_ms = max(0, explicit_start)
            linked_line = None

        target = tracks_by_type[tt]
        if tt == TrackType.BGM and target.auto_ducking is not None:
            target.auto_ducking.enabled = bool(mn.data.get("auto_ducking", True))

        mn_gain_db = float(mn.data.get("gain_db", 0.0) or 0.0)
        m_clip = AudioClip(
            clip_id=f"clip-{uuid.uuid4().hex[:8]}",
            media_asset_id=asset_id_str,
            linked_line_id=linked_line,
            start_ms=start_ms,
            duration_ms=max(200, dur_ms),
            gain_db=max(-24.0, min(12.0, mn_gain_db)),
            fade_in_ms=20,
            fade_out_ms=40,
            effect_chain=_collect_fx_chain(mn.id, node_map, graph.edges),
        )
        target.clips.append(m_clip)
        compiled_clip_by_node_id[mn.id] = m_clip

    # Deterministically sync review_sticky_node notes into draft ReviewAnnotationRow markers
    if opts.sync_review_notes:
        for sn in [n for n in graph.nodes if n.type == CanvasNodeType.REVIEW_STICKY_NODE]:
            note_text = str(sn.data.get("note") or "").strip()
            if not note_text:
                continue
            anchor_clip: AudioClip | None = None
            for edge in graph.edges:
                peer_id = edge.source if edge.target == sn.id else edge.target if edge.source == sn.id else None
                if peer_id and peer_id in compiled_clip_by_node_id:
                    anchor_clip = compiled_clip_by_node_id[peer_id]
                    break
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


# ---------------------------------------------------------------------------
# Timeline Endpoints
# ---------------------------------------------------------------------------

@router.get("/api/v1/episodes/{episode_id}/timeline", response_model=TimelineJSON)
async def get_timeline(
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> TimelineJSON:
    ep = await _get_episode_or_404(session, episode_id)
    if ep.timeline_json:
        return TimelineJSON.model_validate(ep.timeline_json)
    return _default_timeline(episode_id)


@router.put("/api/v1/episodes/{episode_id}/timeline", response_model=TimelineJSON)
async def save_timeline(
    episode_id: str,
    payload: TimelineJSON,
    session: AsyncSession = Depends(get_db_session),
) -> TimelineJSON:
    ep = await _get_episode_or_404(session, episode_id)
    tl = payload.model_copy(update={"episode_id": episode_id})
    ep.timeline_json = dict(tl.model_dump(mode="json"))
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    return tl


# ---------------------------------------------------------------------------
# FX Presets & 5-8s Loop Audition Endpoints
# ---------------------------------------------------------------------------

class EffectPresetDTO(BaseModel):
    preset_id: str
    name: str
    category: str
    tier: EffectTier
    is_public: bool
    chain: list[EffectChainNode]
    created_by: str | None = None
    created_at: datetime


class EffectPresetCreateRequest(BaseModel):
    name: str
    category: str = "scene"
    tier: EffectTier = EffectTier.BUILTIN_DSP
    is_public: bool = True
    chain: list[EffectChainNode] = Field(default_factory=list)
    created_by: str | None = "studio"


class FxAuditionRequest(BaseModel):
    media_asset_id: str
    start_ms: int = Field(default=0, ge=0)
    duration_ms: int = Field(default=6000, ge=500, le=8000)
    effect_chain: list[EffectChainNode] = Field(default_factory=list)
    project_id: str | None = None


def _preset_row_to_dto(row: EffectPresetRow) -> EffectPresetDTO:
    return EffectPresetDTO(
        preset_id=row.preset_id,
        name=row.name,
        category=row.category,
        tier=EffectTier(row.tier),
        is_public=row.is_public,
        chain=[EffectChainNode.model_validate(n) for n in (row.chain_json or [])],
        created_by=row.created_by,
        created_at=row.created_at,
    )


async def _seed_default_presets(session: AsyncSession) -> None:
    defaults = [
        EffectPresetRow(
            preset_id="preset-broadcast-warm",
            name="广电播音温暖人声",
            category="voice",
            tier=EffectTier.BUILTIN_DSP.value,
            is_public=True,
            chain_json=[
                EffectChainNode(
                    node_id="p-bw-1",
                    plugin_id="builtin-dsp",
                    effect_name="voice_chain",
                    tier=EffectTier.BUILTIN_DSP,
                    parameters={"low_cut_hz": 90.0, "compressor_enabled": True, "threshold_db": -18.0, "ratio": 3.0},
                ).model_dump(mode="json")
            ],
            created_by="system",
            created_at=_utc_now(),
        ),
        EffectPresetRow(
            preset_id="preset-phone-call",
            name="电话通话质感",
            category="scene",
            tier=EffectTier.WEB_IR_PRESET.value,
            is_public=True,
            chain_json=[
                EffectChainNode(
                    node_id="p-pc-1",
                    plugin_id="builtin-ir",
                    effect_name="phone",
                    tier=EffectTier.WEB_IR_PRESET,
                    parameters={"wet_dry_mix": 0.65, "low_cut_hz": 320.0, "high_cut_hz": 3400.0},
                ).model_dump(mode="json")
            ],
            created_by="system",
            created_at=_utc_now(),
        ),
    ]
    for d in defaults:
        session.add(d)
    await session.commit()


@router.get("/api/v1/fx/presets", response_model=list[EffectPresetDTO])
async def list_fx_presets(
    session: AsyncSession = Depends(get_db_session),
) -> list[EffectPresetDTO]:
    rows = (
        await session.execute(select(EffectPresetRow).order_by(EffectPresetRow.created_at.desc()))
    ).scalars().all()
    if not rows:
        await _seed_default_presets(session)
        rows = (
            await session.execute(select(EffectPresetRow).order_by(EffectPresetRow.created_at.desc()))
        ).scalars().all()
    return [_preset_row_to_dto(r) for r in rows]


@router.post("/api/v1/fx/presets", response_model=EffectPresetDTO, status_code=status.HTTP_201_CREATED)
async def create_fx_preset(
    payload: EffectPresetCreateRequest,
    session: AsyncSession = Depends(get_db_session),
) -> EffectPresetDTO:
    row = EffectPresetRow(
        preset_id=f"preset-{uuid.uuid4().hex[:10]}",
        name=payload.name.strip(),
        category=payload.category,
        tier=payload.tier.value,
        is_public=payload.is_public,
        chain_json=[n.model_dump(mode="json") for n in payload.chain],
        created_by=payload.created_by,
        created_at=_utc_now(),
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return _preset_row_to_dto(row)


@router.delete("/api/v1/fx/presets/{preset_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_fx_preset(
    preset_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    row = await session.get(EffectPresetRow, preset_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Preset '{preset_id}' not found")
    await session.delete(row)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/api/v1/fx/audition")
async def audition_fx_loop(
    payload: FxAuditionRequest,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    registry: PluginRegistryService = Depends(get_registry),
) -> Response:
    """Render a 5-8s loop audition snippet through Pedalboard/VST and stream lightweight Opus."""
    asset_row = await session.get(MediaAssetRow, payload.media_asset_id)
    if asset_row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"MediaAsset '{payload.media_asset_id}' not found",
        )
    master_wav = await storage.download_bytes(asset_row.master_s3_key)
    audio, sr = await asyncio.to_thread(read_wav_float32, master_wav)

    start_idx = min(audio.shape[0], int(round(payload.start_ms * sr / 1000.0)))
    dur_samples = max(1, int(round(payload.duration_ms * sr / 1000.0)))
    sliced = audio[start_idx : start_idx + dur_samples]
    if sliced.shape[0] == 0:
        sliced = audio[: min(audio.shape[0], dur_samples)]

    cur = sliced
    for node in payload.effect_chain:
        if node.bypass:
            continue
        if node.tier == EffectTier.EXTERNAL_VST:
            in_wav = await asyncio.to_thread(write_wav_pcm24, cur, sr)
            _, fx_res = await registry.invoke(
                session=session,
                capability=PluginCapability.AUDIO_FX,
                payload={
                    "effect_name": node.effect_name,
                    "audio_b64": base64.b64encode(in_wav).decode("ascii"),
                    "parameters": dict(node.parameters),
                    "raw_state_b64": node.raw_state_b64,
                    "audition_start_ms": payload.start_ms,
                    "audition_duration_ms": payload.duration_ms,
                    "sample_rate": sr,
                },
                plugin_id=node.plugin_id,
                project_id=payload.project_id,
            )
            out_wav = await pull_audio_bytes(
                audio_url=fx_res.get("output_audio_url"),
                audio_b64=fx_res.get("output_audio_b64"),
            )
            cur, proc_sr = await asyncio.to_thread(read_wav_float32, out_wav)
            if proc_sr != sr:
                cur = await asyncio.to_thread(resample_audio, cur, proc_sr, sr)
        else:
            cur = await asyncio.to_thread(process_pedalboard_node, cur, sr, node, False)

    cur = await asyncio.to_thread(apply_zero_crossing_fades, cur, sr, 10, 10)
    out_wav_bytes = await asyncio.to_thread(write_wav_pcm24, cur, sr)
    opus_bytes = await asyncio.to_thread(transcode_preview_opus, out_wav_bytes)
    return Response(
        content=opus_bytes,
        media_type="audio/ogg",
        headers={"Cache-Control": "no-store"},
    )
