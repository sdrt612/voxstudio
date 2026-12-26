from __future__ import annotations

import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    CharacterBible,
    Episode,
    PluginCapability,
    PluginUsageRecord,
    Project,
    ProjectMember,
    ProjectMode,
    ReviewStage,
    VersionSnapshot,
)

from ..core.database import yield_session
from ..models.tables import (
    CharacterBibleRow,
    EpisodeRow,
    EpisodeSnapshotRow,
    PluginUsageLogRow,
    ProjectRow,
)

router = APIRouter(prefix="/api/v1/projects", tags=["projects"])


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


class ProjectCreateRequest(BaseModel):
    title: str
    mode: ProjectMode = ProjectMode.RADIO_DRAMA
    description: str = ""
    members: list[ProjectMember] = Field(default_factory=list)
    create_initial_episode: bool = True
    initial_episode_title: str = "第 1 集"


class ProjectUpdateRequest(BaseModel):
    title: str | None = None
    mode: ProjectMode | None = None
    description: str | None = None
    members: list[ProjectMember] | None = None


class EpisodeCreateRequest(BaseModel):
    title: str
    episode_number: int | None = Field(default=None, ge=1)


class EpisodeUpdateRequest(BaseModel):
    title: str | None = None
    review_stage: ReviewStage | None = None
    script_ir: dict[str, Any] | None = None
    canvas_graph: dict[str, Any] | None = None
    timeline_json: dict[str, Any] | None = None


class SnapshotCreateRequest(BaseModel):
    label: str
    created_by: str = "director"


class CharacterBibleCreateRequest(BaseModel):
    name: str
    aliases: list[str] = Field(default_factory=list)
    voice_asset_id: str | None = None
    preferred_tts_plugin_id: str | None = None
    default_params: dict[str, Any] = Field(default_factory=dict)


class CharacterBibleUpdateRequest(BaseModel):
    name: str | None = None
    aliases: list[str] | None = None
    voice_asset_id: str | None = None
    preferred_tts_plugin_id: str | None = None
    default_params: dict[str, Any] | None = None


def _snapshot_row_to_dto(row: EpisodeSnapshotRow) -> VersionSnapshot:
    return VersionSnapshot(
        snapshot_id=row.snapshot_id,
        episode_id=row.episode_id,
        version_number=row.version_number,
        label=row.label,
        created_by=row.created_by,
        created_at=row.created_at,
        payload=dict(row.payload_json or {}),
    )


async def _episode_row_to_dto(session: AsyncSession, row: EpisodeRow) -> Episode:
    snaps_stmt = (
        select(EpisodeSnapshotRow)
        .where(EpisodeSnapshotRow.episode_id == row.episode_id)
        .order_by(EpisodeSnapshotRow.version_number.desc())
    )
    snap_rows = (await session.execute(snaps_stmt)).scalars().all()
    return Episode(
        episode_id=row.episode_id,
        project_id=row.project_id,
        title=row.title,
        episode_number=row.episode_number,
        review_stage=ReviewStage(row.review_stage),
        script_ir=dict(row.script_ir_json) if row.script_ir_json is not None else None,
        canvas_graph=dict(row.canvas_graph_json) if row.canvas_graph_json is not None else None,
        timeline_json=dict(row.timeline_json) if row.timeline_json is not None else None,
        snapshots=[_snapshot_row_to_dto(s) for s in snap_rows],
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


async def _project_row_to_dto(session: AsyncSession, row: ProjectRow) -> Project:
    ep_stmt = (
        select(EpisodeRow)
        .where(EpisodeRow.project_id == row.project_id)
        .order_by(EpisodeRow.episode_number.asc(), EpisodeRow.created_at.asc())
    )
    ep_rows = (await session.execute(ep_stmt)).scalars().all()
    episodes = [await _episode_row_to_dto(session, ep) for ep in ep_rows]

    usage_stmt = (
        select(
            PluginUsageLogRow.plugin_id,
            PluginUsageLogRow.capability,
            func.count(PluginUsageLogRow.id),
            func.coalesce(func.sum(PluginUsageLogRow.audio_duration_ms), 0),
            func.coalesce(func.sum(PluginUsageLogRow.estimated_cost_usd), 0.0),
        )
        .where(PluginUsageLogRow.project_id == row.project_id)
        .group_by(PluginUsageLogRow.plugin_id, PluginUsageLogRow.capability)
    )
    usage_rows = (await session.execute(usage_stmt)).all()
    usage = [
        PluginUsageRecord(
            plugin_id=pid,
            capability=PluginCapability(cap),
            call_count=int(cnt),
            total_duration_ms=int(dur),
            estimated_cost_usd=float(cost),
        )
        for pid, cap, cnt, dur, cost in usage_rows
    ]

    return Project(
        project_id=row.project_id,
        title=row.title,
        mode=ProjectMode(row.mode),
        description=row.description,
        members=[ProjectMember.model_validate(m) for m in (row.members_json or [])],
        episodes=episodes,
        plugin_usage=usage,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _character_row_to_dto(row: CharacterBibleRow) -> CharacterBible:
    return CharacterBible(
        character_id=row.character_id,
        name=row.name,
        aliases=list(row.aliases_json or []),
        voice_asset_id=row.voice_asset_id,
        preferred_tts_plugin_id=row.preferred_tts_plugin_id,
        default_params=dict(row.default_params_json or {}),
    )


@router.get("", response_model=list[Project])
async def list_projects(
    session: AsyncSession = Depends(get_db_session),
) -> list[Project]:
    stmt = select(ProjectRow).order_by(ProjectRow.updated_at.desc())
    rows = (await session.execute(stmt)).scalars().all()
    return [await _project_row_to_dto(session, r) for r in rows]


@router.post("", response_model=Project, status_code=status.HTTP_201_CREATED)
async def create_project(
    payload: ProjectCreateRequest,
    session: AsyncSession = Depends(get_db_session),
) -> Project:
    now = _utc_now()
    project_id = f"proj-{uuid.uuid4().hex[:10]}"
    row = ProjectRow(
        project_id=project_id,
        title=payload.title.strip(),
        mode=payload.mode.value,
        description=payload.description,
        members_json=[m.model_dump(mode="json") for m in payload.members],
        created_at=now,
        updated_at=now,
    )
    session.add(row)
    await session.flush()
    if payload.create_initial_episode:
        ep_id = f"ep-{uuid.uuid4().hex[:10]}"
        session.add(
            EpisodeRow(
                episode_id=ep_id,
                project_id=project_id,
                title=payload.initial_episode_title,
                episode_number=1,
                review_stage=ReviewStage.DRAFT.value,
                created_at=now,
                updated_at=now,
            )
        )
    await session.commit()
    await session.refresh(row)
    return await _project_row_to_dto(session, row)


@router.get("/{project_id}", response_model=Project)
async def get_project(
    project_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> Project:
    row = await session.get(ProjectRow, project_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    return await _project_row_to_dto(session, row)


@router.patch("/{project_id}", response_model=Project)
async def update_project(
    project_id: str,
    payload: ProjectUpdateRequest,
    session: AsyncSession = Depends(get_db_session),
) -> Project:
    row = await session.get(ProjectRow, project_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    updates = payload.model_dump(exclude_unset=True)
    if "title" in updates and updates["title"] is not None:
        row.title = updates["title"].strip()
    if "mode" in updates and updates["mode"] is not None:
        row.mode = payload.mode.value  # type: ignore[union-attr]
    if "description" in updates and updates["description"] is not None:
        row.description = updates["description"]
    if "members" in updates and updates["members"] is not None:
        row.members_json = [m.model_dump(mode="json") for m in (payload.members or [])]
    row.updated_at = _utc_now()
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return await _project_row_to_dto(session, row)


@router.delete("/{project_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_project(
    project_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    row = await session.get(ProjectRow, project_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await session.delete(row)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{project_id}/episodes", response_model=Episode, status_code=status.HTTP_201_CREATED)
async def create_episode(
    project_id: str,
    payload: EpisodeCreateRequest,
    session: AsyncSession = Depends(get_db_session),
) -> Episode:
    proj = await session.get(ProjectRow, project_id)
    if proj is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    ep_num = payload.episode_number
    if ep_num is None:
        max_stmt = select(func.coalesce(func.max(EpisodeRow.episode_number), 0)).where(
            EpisodeRow.project_id == project_id
        )
        ep_num = int((await session.execute(max_stmt)).scalar_one()) + 1

    now = _utc_now()
    ep = EpisodeRow(
        episode_id=f"ep-{uuid.uuid4().hex[:10]}",
        project_id=project_id,
        title=payload.title.strip(),
        episode_number=ep_num,
        review_stage=ReviewStage.DRAFT.value,
        created_at=now,
        updated_at=now,
    )
    proj.updated_at = now
    session.add(ep)
    session.add(proj)
    await session.commit()
    await session.refresh(ep)
    return await _episode_row_to_dto(session, ep)


@router.get("/{project_id}/episodes/{episode_id}", response_model=Episode)
async def get_episode(
    project_id: str,
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> Episode:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    return await _episode_row_to_dto(session, ep)


@router.patch("/{project_id}/episodes/{episode_id}", response_model=Episode)
async def update_episode(
    project_id: str,
    episode_id: str,
    payload: EpisodeUpdateRequest,
    session: AsyncSession = Depends(get_db_session),
) -> Episode:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    updates = payload.model_dump(exclude_unset=True)
    if "title" in updates and updates["title"] is not None:
        ep.title = updates["title"].strip()
    if "review_stage" in updates and updates["review_stage"] is not None:
        ep.review_stage = payload.review_stage.value  # type: ignore[union-attr]
    if "script_ir" in updates:
        ep.script_ir_json = dict(updates["script_ir"]) if updates["script_ir"] is not None else None
    if "canvas_graph" in updates:
        ep.canvas_graph_json = dict(updates["canvas_graph"]) if updates["canvas_graph"] is not None else None
    if "timeline_json" in updates:
        ep.timeline_json = dict(updates["timeline_json"]) if updates["timeline_json"] is not None else None
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    return await _episode_row_to_dto(session, ep)


@router.delete("/{project_id}/episodes/{episode_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_episode(
    project_id: str,
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    await session.delete(ep)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{project_id}/episodes/{episode_id}/snapshots", response_model=list[VersionSnapshot])
async def list_episode_snapshots(
    project_id: str,
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> list[VersionSnapshot]:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    stmt = (
        select(EpisodeSnapshotRow)
        .where(EpisodeSnapshotRow.episode_id == episode_id)
        .order_by(EpisodeSnapshotRow.version_number.desc())
    )
    rows = (await session.execute(stmt)).scalars().all()
    return [_snapshot_row_to_dto(s) for s in rows]


@router.post(
    "/{project_id}/episodes/{episode_id}/snapshots",
    response_model=VersionSnapshot,
    status_code=status.HTTP_201_CREATED,
)
async def create_episode_snapshot(
    project_id: str,
    episode_id: str,
    payload: SnapshotCreateRequest,
    session: AsyncSession = Depends(get_db_session),
) -> VersionSnapshot:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    max_stmt = select(func.coalesce(func.max(EpisodeSnapshotRow.version_number), 0)).where(
        EpisodeSnapshotRow.episode_id == episode_id
    )
    next_ver = int((await session.execute(max_stmt)).scalar_one()) + 1
    snap = EpisodeSnapshotRow(
        snapshot_id=f"snap-{uuid.uuid4().hex[:10]}",
        episode_id=episode_id,
        version_number=next_ver,
        label=payload.label.strip(),
        created_by=payload.created_by,
        payload_json={
            "review_stage": ep.review_stage,
            "script_ir": ep.script_ir_json,
            "canvas_graph": ep.canvas_graph_json,
            "timeline_json": ep.timeline_json,
        },
        created_at=_utc_now(),
    )
    session.add(snap)
    await session.commit()
    await session.refresh(snap)
    return _snapshot_row_to_dto(snap)


@router.post(
    "/{project_id}/episodes/{episode_id}/snapshots/{snapshot_id}/restore",
    response_model=Episode,
)
async def restore_episode_snapshot(
    project_id: str,
    episode_id: str,
    snapshot_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> Episode:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    snap = await session.get(EpisodeSnapshotRow, snapshot_id)
    if snap is None or snap.episode_id != episode_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Snapshot '{snapshot_id}' not found")
    data = dict(snap.payload_json or {})
    ep.review_stage = str(data.get("review_stage", ep.review_stage))
    ep.script_ir_json = dict(data["script_ir"]) if data.get("script_ir") is not None else None
    ep.canvas_graph_json = dict(data["canvas_graph"]) if data.get("canvas_graph") is not None else None
    ep.timeline_json = dict(data["timeline_json"]) if data.get("timeline_json") is not None else None
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)
    return await _episode_row_to_dto(session, ep)


@router.get("/{project_id}/characters", response_model=list[CharacterBible])
async def list_characters(
    project_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> list[CharacterBible]:
    proj = await session.get(ProjectRow, project_id)
    if proj is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    stmt = (
        select(CharacterBibleRow)
        .where(CharacterBibleRow.project_id == project_id)
        .order_by(CharacterBibleRow.created_at.asc())
    )
    rows = (await session.execute(stmt)).scalars().all()
    return [_character_row_to_dto(r) for r in rows]


@router.post("/{project_id}/characters", response_model=CharacterBible, status_code=status.HTTP_201_CREATED)
async def create_character(
    project_id: str,
    payload: CharacterBibleCreateRequest,
    session: AsyncSession = Depends(get_db_session),
) -> CharacterBible:
    proj = await session.get(ProjectRow, project_id)
    if proj is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    row = CharacterBibleRow(
        character_id=f"char-{uuid.uuid4().hex[:10]}",
        project_id=project_id,
        name=payload.name.strip(),
        aliases_json=list(payload.aliases),
        voice_asset_id=payload.voice_asset_id,
        preferred_tts_plugin_id=payload.preferred_tts_plugin_id,
        default_params_json=dict(payload.default_params),
        created_at=_utc_now(),
    )
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return _character_row_to_dto(row)


@router.patch("/{project_id}/characters/{character_id}", response_model=CharacterBible)
async def update_character(
    project_id: str,
    character_id: str,
    payload: CharacterBibleUpdateRequest,
    session: AsyncSession = Depends(get_db_session),
) -> CharacterBible:
    row = await session.get(CharacterBibleRow, character_id)
    if row is None or row.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Character '{character_id}' not found")
    updates = payload.model_dump(exclude_unset=True)
    if "name" in updates and updates["name"] is not None:
        row.name = updates["name"].strip()
    if "aliases" in updates and updates["aliases"] is not None:
        row.aliases_json = list(updates["aliases"])
    if "voice_asset_id" in updates:
        row.voice_asset_id = updates["voice_asset_id"]
    if "preferred_tts_plugin_id" in updates:
        row.preferred_tts_plugin_id = updates["preferred_tts_plugin_id"]
    if "default_params" in updates and updates["default_params"] is not None:
        row.default_params_json = dict(updates["default_params"])
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return _character_row_to_dto(row)


@router.delete("/{project_id}/characters/{character_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_character(
    project_id: str,
    character_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    row = await session.get(CharacterBibleRow, character_id)
    if row is None or row.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Character '{character_id}' not found")
    await session.delete(row)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
