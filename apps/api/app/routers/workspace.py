from __future__ import annotations

import asyncio
import base64
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import APIRouter, Body, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    CanvasEdge,
    CanvasGraph,
    CanvasNode,
    CanvasNodeType,
    EffectChainNode,
    EffectTier,
    PluginCapability,
    ScriptIR,
    TimelineJSON,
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

from ..agents.canvas_director_agent import generate_ai_director_canvas
from ..core.database import yield_session
from ..core.security import (
    PROJECT_EDIT_ROLES,
    AuthenticatedUser,
    get_optional_user,
    record_audit_log,
    require_creator_role,
    require_project_access,
)
from ..models.tables import (
    AsyncJobRow,
    CharacterBibleRow,
    EffectPresetRow,
    EpisodeRow,
    EpisodeSnapshotRow,
    MediaAssetRow,
)
from ..plugins.pipeline import PluginPipelineService, pull_audio_bytes
from ..plugins.registry import PluginRegistryService
from ..services.canvas_compiler import (
    CompileCanvasRequest,
    SynthesizeCanvasNodeRequest,
    compile_canvas_graph,
    compute_canvas_timeline_diff,
    default_timeline,
    sync_single_node_to_timeline,
    synthesize_node_and_persist,
)
from ..services.jobs import job_row_to_dto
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


async def _get_episode_or_404(session: AsyncSession, episode_id: str) -> EpisodeRow:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    return ep


async def _check_expected_version(request: Request, ep: EpisodeRow) -> None:
    raw = request.headers.get("x-expected-version")
    if raw is None or raw.strip() == "":
        return
    try:
        expected = int(raw.strip())
    except ValueError:
        return
    if expected != int(ep.version or 1):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"剧集已被其他协作者更新（当前版本 v{ep.version}，你的版本 v{expected}），请刷新后再保存",
        )


# ---------------------------------------------------------------------------
# Soft Edit Locks (Valkey 30s Lease + Takeover Safety Snapshot)
# ---------------------------------------------------------------------------

@router.get("/api/v1/episodes/{episode_id}/lock")
async def get_episode_lock(
    episode_id: str,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user)
    lock = await request.app.state.edit_locks.get_lock(episode_id)
    return {
        "episode_id": episode_id,
        "version": int(ep.version or 1),
        "locked": lock is not None,
        "lock": lock.to_dict() if lock is not None else None,
    }


@router.post("/api/v1/episodes/{episode_id}/lock/acquire")
async def acquire_episode_lock(
    episode_id: str,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ep = await _get_episode_or_404(session, episode_id)
    uid = user.user_id if user else "usr-admin-seed"
    uname = user.username if user else "admin"
    dname = user.display_name if user else "系统管理员"
    role = user.role if user else "super_admin"
    acquired, info = await request.app.state.edit_locks.acquire_or_renew(
        episode_id,
        user_id=uid,
        username=uname,
        display_name=dname,
        role=role,
        ttl_s=30,
    )
    return {
        "acquired": acquired,
        "is_owner": info.user_id == uid,
        "version": int(ep.version or 1),
        "lock": info.to_dict(),
    }


@router.post("/api/v1/episodes/{episode_id}/lock/release")
async def release_episode_lock(
    episode_id: str,
    request: Request,
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    uid = user.user_id if user else "usr-admin-seed"
    released = await request.app.state.edit_locks.release(episode_id, uid)
    return {"released": released}


@router.post("/api/v1/episodes/{episode_id}/lock/takeover")
async def takeover_episode_lock(
    episode_id: str,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ep = await _get_episode_or_404(session, episode_id)
    if user is not None:
        await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    uid = user.user_id if user else "usr-admin-seed"
    uname = user.username if user else "admin"
    dname = user.display_name if user else "系统管理员"
    role = user.role if user else "super_admin"

    prev, nxt = await request.app.state.edit_locks.force_takeover(
        episode_id,
        user_id=uid,
        username=uname,
        display_name=dname,
        role=role,
        ttl_s=30,
    )
    snapshot_id: str | None = None
    if prev is not None and prev.user_id != uid:
        snaps = (
            await session.execute(
                select(EpisodeSnapshotRow)
                .where(EpisodeSnapshotRow.episode_id == episode_id)
                .order_by(EpisodeSnapshotRow.version_number.desc())
                .limit(1)
            )
        ).scalars().first()
        next_ver = (snaps.version_number + 1) if snaps else 1
        snapshot_id = f"snap-{uuid.uuid4().hex[:10]}"
        session.add(
            EpisodeSnapshotRow(
                snapshot_id=snapshot_id,
                episode_id=episode_id,
                version_number=next_ver,
                label=f"接管前自动保护（原编辑者：{prev.display_name}）",
                created_by=prev.display_name,
                payload_json={
                    "script_ir": ep.script_ir_json,
                    "canvas_graph": ep.canvas_graph_json,
                    "timeline_json": ep.timeline_json,
                },
                created_at=_utc_now(),
            )
        )
        record_audit_log(
            session,
            user=user,
            action="episode.lock.takeover",
            resource_type="episode",
            resource_id=episode_id,
            detail={"previous_holder": prev.display_name, "snapshot_id": snapshot_id},
        )
        await session.commit()
    return {
        "acquired": True,
        "is_owner": True,
        "version": int(ep.version or 1),
        "safety_snapshot_id": snapshot_id,
        "lock": nxt.to_dict(),
    }


# ---------------------------------------------------------------------------
# Canvas Endpoints
# ---------------------------------------------------------------------------

@router.get("/api/v1/episodes/{episode_id}/canvas", response_model=CanvasGraph)
async def get_canvas(
    episode_id: str,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> CanvasGraph:
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user)
    response.headers["X-Episode-Version"] = str(int(ep.version or 1))
    if not ep.canvas_graph_json:
        return CanvasGraph(episode_id=episode_id)
    graph = CanvasGraph.model_validate(ep.canvas_graph_json)
    # Single-source reconciliation: sync takes synthesized in /script into canvas TAKE_COMPARE_NODEs
    if ep.script_ir_json:
        ir = ScriptIR.model_validate(ep.script_ir_json)
        line_map = {ln.line_id: ln for sc in ir.scenes for ln in sc.lines}
        scene_omni_line = {
            sc.scene_id: sc.lines[0]
            for sc in ir.scenes
            if sc.production_mode == "seed_audio_omni" and sc.lines
        }
        changed = False
        for node in graph.nodes:
            if node.type != CanvasNodeType.TAKE_COMPARE_NODE:
                continue
            lid = str(node.data.get("line_id") or "")
            sc_id = str(node.data.get("scene_id") or "")
            src_line = line_map.get(lid) if lid else None
            if src_line is None and node.data.get("generation_mode") == "omni_scene" and sc_id in scene_omni_line:
                src_line = scene_omni_line[sc_id]
            if src_line is None or not src_line.takes:
                continue
            existing_takes = list(node.data.get("takes") or [])
            if (
                len(existing_takes) != len(src_line.takes)
                or node.data.get("active_take_id") != src_line.active_take_id
                or node.data.get("status") != "ready"
            ):
                node.data["line_id"] = src_line.line_id
                node.data["takes"] = [t.model_dump(mode="json") for t in src_line.takes]
                node.data["active_take_id"] = src_line.active_take_id or src_line.takes[-1].take_id
                node.data["status"] = "ready"
                if src_line.qa_report is not None:
                    node.data["qa_report"] = src_line.qa_report.model_dump(mode="json")
                changed = True
        if changed:
            ep.canvas_graph_json = dict(graph.model_dump(mode="json"))
            session.add(ep)
            await session.commit()
    return graph


@router.put("/api/v1/episodes/{episode_id}/canvas", response_model=CanvasGraph)
async def save_canvas(
    episode_id: str,
    payload: CanvasGraph,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> CanvasGraph:
    ep = await _get_episode_or_404(session, episode_id)
    if user is not None:
        await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    await _check_expected_version(request, ep)
    graph = payload.model_copy(update={"episode_id": episode_id})
    ep.canvas_graph_json = dict(graph.model_dump(mode="json"))
    ep.version = int(ep.version or 1) + 1
    ep.workspace_revision = int(ep.workspace_revision or 1) + 1
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    response.headers["X-Episode-Version"] = str(int(ep.version))
    return graph


@router.post("/api/v1/episodes/{episode_id}/canvas/seed-from-script", response_model=CanvasGraph)
async def seed_canvas_from_script(
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> CanvasGraph:
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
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
                    "preferred_tts_plugin_id": ch.preferred_tts_plugin_id or "",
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
            edges.append(CanvasEdge(id=f"e-{script_node_id}-{nid}", source=script_node_id, target=nid, animated=False))
            char_nid = f"node-char-{line.character_id}"
            if any(n.id == char_nid for n in nodes):
                edges.append(CanvasEdge(id=f"e-{char_nid}-{nid}", source=char_nid, target=nid, label="音色", animated=True))
            row_y += 260

    if first_take_id:
        edges.append(CanvasEdge(id=f"e-{first_take_id}-{fx_node_id}", source=first_take_id, target=fx_node_id, label="FX", animated=True))

    latest_bgm = (
        await session.execute(
            select(MediaAssetRow)
            .where(MediaAssetRow.kind == "bgm")
            .order_by(MediaAssetRow.created_at.desc())
            .limit(1)
        )
    ).scalars().first()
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


@router.post("/api/v1/episodes/{episode_id}/canvas/synthesize-node")
async def synthesize_canvas_node(
    episode_id: str,
    payload: SynthesizeCanvasNodeRequest,
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
    storage: StorageBackend = Depends(get_storage),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    try:
        return await synthesize_node_and_persist(session, pipeline, ep, payload, storage=storage)
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


class AIGenerateCanvasRequest(BaseModel):
    llm_plugin_id: str | None = None
    search_plugin_id: str | None = None
    preserve_locked: bool = True
    auto_bind_assets: bool = True
    generation_mode: Literal["per_line", "seed_audio_omni", "hybrid"] = "per_line"


class MaterializeCanvasRequest(BaseModel):
    auto_generate_music_fallback: bool = True
    run_asr_qa: bool = False
    concurrency: int = Field(default=4, ge=1, le=8)
    async_mode: bool = True


class SyncCanvasNodeRequest(BaseModel):
    preserve_trim: bool = True
    ripple_following: bool = False


class QuickProduceRequest(BaseModel):
    raw_text: str
    style_preset: Literal["auto", "radio_drama", "radio_program", "audiobook", "video_dubbing"] = "auto"
    production_mode: Literal["auto", "per_line", "seed_audio_omni"] = "auto"
    skill_ids: list[str] | None = None
    llm_plugin_id: str | None = None
    tts_plugin_id: str | None = None
    apply_broadcast_packaging: bool = True
    async_mode: bool = True


@router.post("/api/v1/episodes/{episode_id}/quick-produce")
async def quick_produce_episode(
    episode_id: str,
    payload: QuickProduceRequest,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """One-click creator fast lane: segment -> voice cards -> AI director -> audio -> timeline."""
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    if not payload.raw_text.strip():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="raw_text cannot be empty")
    job_service = request.app.state.job_service
    job_dto = await job_service.dispatch_quick_produce_job(
        session,
        episode_id=episode_id,
        project_id=ep.project_id,
        raw_text=payload.raw_text,
        style_preset=payload.style_preset,
        production_mode=payload.production_mode,
        skill_ids=payload.skill_ids,
        llm_plugin_id=payload.llm_plugin_id,
        tts_plugin_id=payload.tts_plugin_id,
        apply_broadcast_packaging=payload.apply_broadcast_packaging,
    )
    if payload.async_mode:
        response.status_code = status.HTTP_202_ACCEPTED
        return job_dto

    for _ in range(400):
        cur = await session.get(AsyncJobRow, job_dto["job_id"])
        if cur is not None:
            await session.refresh(cur)
            if cur.status in {"succeeded", "failed"}:
                return job_row_to_dto(cur)
        await asyncio.sleep(0.05)
    return job_dto


@router.post("/api/v1/episodes/{episode_id}/canvas/ai-generate")
async def ai_generate_canvas(
    episode_id: str,
    payload: AIGenerateCanvasRequest | None = Body(default=None),
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """AI Sound Director Agent: build scene-grouped CanvasGraph from ScriptIR."""
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    opts = payload or AIGenerateCanvasRequest()
    try:
        return await generate_ai_director_canvas(
            session,
            registry,
            episode_id,
            llm_plugin_id=opts.llm_plugin_id,
            search_plugin_id=opts.search_plugin_id,
            preserve_locked=opts.preserve_locked,
            auto_bind_assets=opts.auto_bind_assets,
            generation_mode=opts.generation_mode,
        )
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@router.post("/api/v1/episodes/{episode_id}/canvas/materialize")
async def materialize_canvas_assets(
    episode_id: str,
    request: Request,
    response: Response,
    payload: MaterializeCanvasRequest | None = Body(default=None),
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """Batch-synthesize missing dialogue takes & bind/generate missing BGM/SFX nodes."""
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    opts = payload or MaterializeCanvasRequest()
    job_service = request.app.state.job_service
    job_dto = await job_service.dispatch_canvas_materialize_job(
        session,
        episode_id=episode_id,
        project_id=ep.project_id,
        auto_generate_music_fallback=opts.auto_generate_music_fallback,
        run_asr_qa=opts.run_asr_qa,
        concurrency=opts.concurrency,
    )
    if opts.async_mode:
        response.status_code = status.HTTP_202_ACCEPTED
        return job_dto

    # Synchronous wait helper for callers/tests requesting async_mode=False
    for _ in range(300):
        cur = await session.get(AsyncJobRow, job_dto["job_id"])
        if cur is not None:
            await session.refresh(cur)
            if cur.status in {"succeeded", "failed"}:
                return job_row_to_dto(cur)
        await asyncio.sleep(0.05)
    return job_dto


@router.post("/api/v1/episodes/{episode_id}/canvas/diff")
async def preview_canvas_timeline_diff(
    episode_id: str,
    payload: CompileCanvasRequest | None = Body(default=None),
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    """Preview incremental diff between current CanvasGraph and existing TimelineJSON without mutating timeline."""
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user)
    opts = payload or CompileCanvasRequest(mode="incremental")
    existing_tl = TimelineJSON.model_validate(ep.timeline_json) if ep.timeline_json else default_timeline(episode_id)

    # Compile in-memory copy without overwriting ep.timeline_json
    saved_tl_json = ep.timeline_json
    compiled_tl = await compile_canvas_graph(
        session,
        pipeline,
        ep,
        opts.model_copy(update={"mode": "replace", "sync_review_notes": False}),
    )
    ep.timeline_json = saved_tl_json
    session.add(ep)
    await session.commit()

    return compute_canvas_timeline_diff(
        existing_tl,
        compiled_tl,
        ripple_on_take_change=opts.ripple_on_take_change,
    )["diff"]


@router.post("/api/v1/episodes/{episode_id}/canvas/nodes/{node_id}/sync-to-timeline")
async def sync_canvas_node_to_timeline(
    episode_id: str,
    node_id: str,
    payload: SyncCanvasNodeRequest | None = Body(default=None),
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """Hot-update a single canvas node's active Take / FX back into the timeline in place."""
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    opts = payload or SyncCanvasNodeRequest()
    try:
        return await sync_single_node_to_timeline(
            session,
            ep,
            node_id,
            preserve_trim=opts.preserve_trim,
            ripple_following=opts.ripple_following,
        )
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except LookupError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


@router.post("/api/v1/episodes/{episode_id}/canvas/compile", response_model=TimelineJSON)
async def compile_canvas_to_timeline(
    episode_id: str,
    payload: CompileCanvasRequest | None = Body(default=None),
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> TimelineJSON:
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    return await compile_canvas_graph(session, pipeline, ep, payload or CompileCanvasRequest())


# ---------------------------------------------------------------------------
# Timeline Endpoints
# ---------------------------------------------------------------------------

@router.get("/api/v1/episodes/{episode_id}/timeline", response_model=TimelineJSON)
async def get_timeline(
    episode_id: str,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> TimelineJSON:
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user)
    response.headers["X-Episode-Version"] = str(int(ep.version or 1))
    if ep.timeline_json:
        return TimelineJSON.model_validate(ep.timeline_json)
    return default_timeline(episode_id)


@router.put("/api/v1/episodes/{episode_id}/timeline", response_model=TimelineJSON)
async def save_timeline(
    episode_id: str,
    payload: TimelineJSON,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> TimelineJSON:
    ep = await _get_episode_or_404(session, episode_id)
    if user is not None:
        await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    await _check_expected_version(request, ep)
    tl = payload.model_copy(update={"episode_id": episode_id})
    ep.timeline_json = dict(tl.model_dump(mode="json"))
    ep.version = int(ep.version or 1) + 1
    ep.workspace_revision = int(ep.workspace_revision or 1) + 1
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    response.headers["X-Episode-Version"] = str(int(ep.version))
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
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[EffectPresetDTO]:
    rows = (await session.execute(select(EffectPresetRow).order_by(EffectPresetRow.created_at.desc()))).scalars().all()
    if not rows:
        await _seed_default_presets(session)
        rows = (await session.execute(select(EffectPresetRow).order_by(EffectPresetRow.created_at.desc()))).scalars().all()
    return [_preset_row_to_dto(r) for r in rows]


@router.post("/api/v1/fx/presets", response_model=EffectPresetDTO, status_code=status.HTTP_201_CREATED)
async def create_fx_preset(
    payload: EffectPresetCreateRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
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
    user: AuthenticatedUser | None = Depends(require_creator_role()),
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
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Response:
    if payload.project_id:
        await require_project_access(session, payload.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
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

    cfg = request.app.state.settings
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
                allow_private_urls=cfg.allow_private_plugin_urls,
                allowed_hosts=cfg.ssrf_allowlist(),
            )
            cur, proc_sr = await asyncio.to_thread(read_wav_float32, out_wav)
            if proc_sr != sr:
                cur = await asyncio.to_thread(resample_audio, cur, proc_sr, sr)
        else:
            cur = await asyncio.to_thread(process_pedalboard_node, cur, sr, node, False)

    cur = await asyncio.to_thread(apply_zero_crossing_fades, cur, sr, 10, 10)
    out_wav_bytes = await asyncio.to_thread(write_wav_pcm24, cur, sr)
    opus_bytes = await asyncio.to_thread(transcode_preview_opus, out_wav_bytes)
    return Response(content=opus_bytes, media_type="audio/ogg", headers={"Cache-Control": "no-store"})


class PatchClipRequest(BaseModel):
    text: str = Field(min_length=1, max_length=2000)
    tts_plugin_id: str | None = None
    character_id: str | None = None
    emotion_tag: str = "neutral"
    speed_factor: float = Field(default=1.0, gt=0.25, le=3.0)
    target_duration_ms: int | None = Field(default=None, ge=100, le=60000)
    voice_id: str | None = None


@router.post("/api/v1/episodes/{episode_id}/timeline/patch-clip")
async def patch_timeline_clip(
    episode_id: str,
    payload: PatchClipRequest,
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """Synthesize a short localized patch audio clip for non-destructive Clip Editor replacement."""
    ep = await _get_episode_or_404(session, episode_id)
    await require_project_access(session, ep.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    chosen_plugin = payload.tts_plugin_id
    chosen_voice = payload.voice_id

    if payload.character_id:
        char_row = await session.get(CharacterBibleRow, payload.character_id)
        if char_row is not None:
            if not chosen_plugin and char_row.preferred_tts_plugin_id:
                chosen_plugin = char_row.preferred_tts_plugin_id
            if not chosen_voice:
                params = char_row.default_params_json or {}
                if isinstance(params, dict) and params.get("voice_id"):
                    chosen_voice = str(params["voice_id"])
                elif char_row.voice_asset_id:
                    chosen_voice = char_row.voice_asset_id

    tts_req = TTSRequest(
        text=payload.text.strip(),
        voice_id=chosen_voice,
        emotion_tag=payload.emotion_tag,
        speed_factor=payload.speed_factor,
        target_duration_ms=payload.target_duration_ms,
        sample_rate=48000,
    )
    res = await pipeline.synthesize_with_pipeline(
        session=session,
        tts_request=tts_req,
        plugin_id=chosen_plugin,
        project_id=ep.project_id,
        asset_name=f"{ep.episode_id}_patch_{uuid.uuid4().hex[:6]}",
        run_asr_qa=False,
    )
    return {
        "media_asset": res["media_asset"],
        "plugin_id": res["plugin_id"],
    }
