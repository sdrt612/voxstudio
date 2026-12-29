from __future__ import annotations

import io
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, HTTPException, Request, Response, UploadFile, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    BroadcastPackaging,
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
from ..core.security import (
    PROJECT_EDIT_ROLES,
    PROJECT_ROLES,
    AuthenticatedUser,
    get_optional_user,
    get_user_group_ids,
    is_system_admin,
    record_audit_log,
    require_creator_role,
    require_project_access,
    require_roles,
)
from ..models.tables import (
    CharacterBibleRow,
    EpisodeRow,
    EpisodeSnapshotRow,
    MediaAssetRow,
    PluginUsageLogRow,
    ProjectMemberRow,
    ProjectRow,
    RenderJobRow,
    UserRow,
)
from ..services.prompt_registry import FORMAT_DEFAULT_SKILLS
from ..services.storage import StorageBackend

router = APIRouter(prefix="/api/v1/projects", tags=["projects"])

_MAX_COVER_BYTES = 5 * 1024 * 1024
_COVER_MIME_MAP = {
    ".webp": "image/webp",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
}
_CONTENT_TYPE_EXT = {
    "image/webp": ".webp",
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
}
_STAGE_RANK = {
    ReviewStage.DRAFT: 0,
    ReviewStage.REVIEW_1: 1,
    ReviewStage.REVIEW_2: 2,
    ReviewStage.REVIEW_3: 3,
    ReviewStage.FINAL: 4,
}


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage


def _estimate_episode_duration_ms(row: EpisodeRow) -> int:
    tl = row.timeline_json
    if isinstance(tl, dict):
        max_end = 0
        for trk in tl.get("tracks") or []:
            if not isinstance(trk, dict):
                continue
            for cl in trk.get("clips") or []:
                if not isinstance(cl, dict):
                    continue
                end = int(cl.get("start_ms") or 0) + int(cl.get("duration_ms") or 0)
                if end > max_end:
                    max_end = end
        if max_end > 0:
            return max_end
    ir = row.script_ir_json
    if isinstance(ir, dict):
        total = 0
        for sc in ir.get("scenes") or []:
            if not isinstance(sc, dict):
                continue
            if sc.get("scene_kind") == "audio_slot":
                total += int(sc.get("slot_duration_ms") or ((sc.get("target_duration_s") or 0) * 1000))
                continue
            for ln in sc.get("lines") or []:
                if not isinstance(ln, dict):
                    continue
                takes = ln.get("takes") or []
                active_id = ln.get("active_take_id")
                chosen = next((t for t in takes if isinstance(t, dict) and t.get("take_id") == active_id), None)
                if chosen is None and takes and isinstance(takes[-1], dict):
                    chosen = takes[-1]
                if chosen:
                    total += int(chosen.get("duration_ms") or 0)
        return total
    return 0


class ProjectCreateRequest(BaseModel):
    title: str
    mode: ProjectMode = ProjectMode.RADIO_DRAMA
    description: str = ""
    cover_preset: str | None = None
    members: list[ProjectMember] = Field(default_factory=list)
    group_id: str | None = None
    is_shared: bool = False
    create_initial_episode: bool = True
    initial_episode_title: str = "第 1 集"
    initial_hosts: list[str] = Field(default_factory=list, max_length=6)
    program_format: str | None = None
    default_skill_ids: list[str] | None = None
    target_duration_s: int | None = Field(default=None, ge=0)
    broadcast_packaging: BroadcastPackaging | None = None


class ProjectUpdateRequest(BaseModel):
    title: str | None = None
    mode: ProjectMode | None = None
    description: str | None = None
    cover_preset: str | None = None
    clear_cover: bool = False
    members: list[ProjectMember] | None = None
    program_format: str | None = None
    default_skill_ids: list[str] | None = None
    target_duration_s: int | None = Field(default=None, ge=0)
    template_episode_id: str | None = None
    broadcast_packaging: BroadcastPackaging | None = None


class CloneEpisodeRequest(BaseModel):
    title: str
    source_episode_id: str | None = None
    inherit_script_structure: bool = True
    clear_dialogue_takes: bool = True
    inherit_packaging_tracks: bool = True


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

    rnd_stmt = (
        select(RenderJobRow)
        .where(
            RenderJobRow.episode_id == row.episode_id,
            RenderJobRow.status == "succeeded",
            RenderJobRow.output_media_asset_id.is_not(None),
        )
        .order_by(RenderJobRow.created_at.desc())
        .limit(1)
    )
    latest_render = (await session.execute(rnd_stmt)).scalars().first()
    latest_master_id = latest_render.output_media_asset_id if latest_render is not None else None
    duration_ms = 0
    if latest_master_id:
        master_row = await session.get(MediaAssetRow, latest_master_id)
        if master_row is not None and master_row.duration_ms:
            duration_ms = int(master_row.duration_ms)
    if duration_ms <= 0:
        duration_ms = _estimate_episode_duration_ms(row)

    has_script = bool(isinstance(row.script_ir_json, dict) and (row.script_ir_json.get("scenes") or []))
    has_canvas = bool(isinstance(row.canvas_graph_json, dict) and (row.canvas_graph_json.get("nodes") or []))
    has_timeline = bool(
        isinstance(row.timeline_json, dict)
        and any((t.get("clips") or []) for t in (row.timeline_json.get("tracks") or []) if isinstance(t, dict))
    )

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
        duration_ms=duration_ms,
        latest_master_asset_id=latest_master_id,
        has_script=has_script,
        has_canvas=has_canvas,
        has_timeline=has_timeline,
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

    char_cnt = int(
        (
            await session.execute(
                select(func.count(CharacterBibleRow.character_id)).where(
                    CharacterBibleRow.project_id == row.project_id
                )
            )
        ).scalar()
        or 0
    )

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

    latest_stage = (
        max((ep.review_stage for ep in episodes), key=lambda st: _STAGE_RANK.get(st, 0))
        if episodes
        else ReviewStage.DRAFT
    )
    cover_url = (
        f"/api/v1/projects/{row.project_id}/cover?v={int(row.updated_at.timestamp())}"
        if row.cover_s3_key
        else None
    )
    rcfg = dict(row.radio_config_json or {})
    pkg_raw = rcfg.get("broadcast_packaging")
    packaging = (
        BroadcastPackaging.model_validate(pkg_raw)
        if isinstance(pkg_raw, dict)
        else None
    )

    return Project(
        project_id=row.project_id,
        title=row.title,
        mode=ProjectMode(row.mode),
        description=row.description,
        cover_s3_key=row.cover_s3_key,
        cover_preset=row.cover_preset,
        cover_url=cover_url,
        program_format=rcfg.get("program_format"),
        default_skill_ids=list(rcfg.get("default_skill_ids") or []),
        target_duration_s=rcfg.get("target_duration_s"),
        template_episode_id=rcfg.get("template_episode_id"),
        broadcast_packaging=packaging,
        members=[ProjectMember.model_validate(m) for m in (row.members_json or [])],
        episodes=episodes,
        plugin_usage=usage,
        episode_count=len(episodes),
        total_duration_ms=sum(ep.duration_ms for ep in episodes),
        character_count=char_cnt,
        latest_stage=latest_stage,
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
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[Project]:
    stmt = select(ProjectRow).order_by(ProjectRow.updated_at.desc())
    rows = (await session.execute(stmt)).scalars().all()
    cfg = request.app.state.settings
    if cfg.effective_auth_mode() == "strict" and current_user is not None and not is_system_admin(current_user):
        gids = set(await get_user_group_ids(session, current_user.user_id))
        pm_pids = set(
            (
                await session.execute(
                    select(ProjectMemberRow.project_id).where(
                        ProjectMemberRow.user_id == current_user.user_id
                    )
                )
            ).scalars().all()
        )
        rows = [
            r
            for r in rows
            if r.is_shared
            or r.owner_id == current_user.user_id
            or r.project_id in pm_pids
            or (r.group_id and r.group_id in gids)
        ]
    return [await _project_row_to_dto(session, r) for r in rows]


@router.post("", response_model=Project, status_code=status.HTTP_201_CREATED)
async def create_project(
    payload: ProjectCreateRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Project:
    now = _utc_now()
    project_id = f"proj-{uuid.uuid4().hex[:10]}"
    resolved_skills = (
        list(payload.default_skill_ids)
        if payload.default_skill_ids is not None
        else (
            list(FORMAT_DEFAULT_SKILLS.get(payload.program_format or "", []))
            if payload.mode == ProjectMode.RADIO_PROGRAM and payload.program_format
            else []
        )
    )
    radio_cfg: dict[str, Any] = {}
    if payload.program_format:
        radio_cfg["program_format"] = payload.program_format
    if resolved_skills:
        radio_cfg["default_skill_ids"] = resolved_skills
    if payload.target_duration_s is not None:
        radio_cfg["target_duration_s"] = int(payload.target_duration_s)
    if payload.broadcast_packaging is not None:
        radio_cfg["broadcast_packaging"] = payload.broadcast_packaging.model_dump(mode="json")

    owner_id = current_user.user_id if current_user else None
    group_id = payload.group_id
    if not group_id and current_user is not None:
        gids = await get_user_group_ids(session, current_user.user_id)
        group_id = gids[0] if gids else "grp-default"

    row = ProjectRow(
        project_id=project_id,
        title=payload.title.strip(),
        mode=payload.mode.value,
        description=payload.description,
        cover_preset=payload.cover_preset,
        radio_config_json=radio_cfg or None,
        group_id=group_id,
        owner_id=owner_id,
        is_shared=payload.is_shared,
        members_json=[m.model_dump(mode="json") for m in payload.members],
        created_at=now,
        updated_at=now,
    )
    session.add(row)
    await session.flush()
    if owner_id and await session.get(UserRow, owner_id) is not None:
        session.add(
            ProjectMemberRow(
                project_id=project_id,
                user_id=owner_id,
                project_role="producer",
                added_by=owner_id,
                created_at=now,
            )
        )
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
    seen_hosts: set[str] = set()
    for raw_host in payload.initial_hosts[:6]:
        host_name = raw_host.strip()
        if not host_name:
            continue
        key = host_name.lower()
        if key in seen_hosts:
            continue
        seen_hosts.add(key)
        session.add(
            CharacterBibleRow(
                character_id=f"char-{uuid.uuid4().hex[:10]}",
                project_id=project_id,
                name=host_name,
                aliases_json=[],
                voice_asset_id=None,
                preferred_tts_plugin_id=None,
                default_params_json={"role": "host"} if payload.mode == ProjectMode.RADIO_PROGRAM else {},
                created_at=now,
            )
        )
    await session.commit()
    await session.refresh(row)
    return await _project_row_to_dto(session, row)


class AddProjectMemberRequest(BaseModel):
    user_id: str
    project_role: str = Field(default="editor")


@router.get("/{project_id}/members")
async def list_project_members(
    project_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    if await session.get(ProjectRow, project_id) is None:
        raise HTTPException(status_code=404, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user)
    rows = (
        await session.execute(
            select(ProjectMemberRow, UserRow)
            .join(UserRow, UserRow.user_id == ProjectMemberRow.user_id)
            .where(ProjectMemberRow.project_id == project_id)
            .order_by(ProjectMemberRow.created_at.asc())
        )
    ).all()
    return [
        {
            "user_id": u.user_id,
            "username": u.username,
            "display_name": u.display_name,
            "system_role": u.role,
            "project_role": pm.project_role,
            "added_by": pm.added_by,
            "created_at": pm.created_at.isoformat(),
        }
        for pm, u in rows
    ]


@router.post("/{project_id}/members")
async def upsert_project_member(
    project_id: str,
    payload: AddProjectMemberRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    if await session.get(ProjectRow, project_id) is None:
        raise HTTPException(status_code=404, detail=f"Project '{project_id}' not found")
    if payload.project_role not in PROJECT_ROLES:
        raise HTTPException(status_code=400, detail=f"Invalid project_role '{payload.project_role}'")
    await require_project_access(session, project_id, current_user, allowed_roles={"producer"})
    target_user = await session.get(UserRow, payload.user_id)
    if target_user is None:
        raise HTTPException(status_code=404, detail="Target user not found")

    existing = (
        await session.execute(
            select(ProjectMemberRow).where(
                ProjectMemberRow.project_id == project_id,
                ProjectMemberRow.user_id == payload.user_id,
            )
        )
    ).scalars().first()
    if existing is None:
        existing = ProjectMemberRow(
            project_id=project_id,
            user_id=payload.user_id,
            project_role=payload.project_role,
            added_by=current_user.user_id if current_user else None,
            created_at=_utc_now(),
        )
    else:
        existing.project_role = payload.project_role
    session.add(existing)
    record_audit_log(
        session,
        user=current_user,
        action="project.member.upsert",
        resource_type="project",
        resource_id=project_id,
        detail={"target_user_id": payload.user_id, "project_role": payload.project_role},
    )
    await session.commit()
    return {
        "user_id": target_user.user_id,
        "username": target_user.username,
        "display_name": target_user.display_name,
        "project_role": existing.project_role,
    }


@router.delete("/{project_id}/members/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_project_member(
    project_id: str,
    user_id: str,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Response:
    await require_project_access(session, project_id, current_user, allowed_roles={"producer"})
    existing = (
        await session.execute(
            select(ProjectMemberRow).where(
                ProjectMemberRow.project_id == project_id,
                ProjectMemberRow.user_id == user_id,
            )
        )
    ).scalars().first()
    if existing is not None:
        await session.delete(existing)
        record_audit_log(
            session,
            user=current_user,
            action="project.member.remove",
            resource_type="project",
            resource_id=project_id,
            detail={"target_user_id": user_id},
        )
        await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{project_id}", response_model=Project)
async def get_project(
    project_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Project:
    row = await session.get(ProjectRow, project_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user)
    return await _project_row_to_dto(session, row)


@router.patch("/{project_id}", response_model=Project)
async def update_project(
    project_id: str,
    payload: ProjectUpdateRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Project:
    row = await session.get(ProjectRow, project_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles={"producer"})
    updates = payload.model_dump(exclude_unset=True)
    if "title" in updates and updates["title"] is not None:
        row.title = updates["title"].strip()
    if "mode" in updates and updates["mode"] is not None:
        row.mode = payload.mode.value  # type: ignore[union-attr]
    if "description" in updates and updates["description"] is not None:
        row.description = updates["description"]
    if "cover_preset" in updates:
        row.cover_preset = payload.cover_preset
    if payload.clear_cover:
        row.cover_s3_key = None
    if "members" in updates and updates["members"] is not None:
        row.members_json = [m.model_dump(mode="json") for m in (payload.members or [])]
    if any(
        k in updates
        for k in ("program_format", "default_skill_ids", "target_duration_s", "template_episode_id", "broadcast_packaging")
    ):
        merged_cfg = dict(row.radio_config_json or {})
        if "program_format" in updates:
            merged_cfg["program_format"] = payload.program_format
        if "default_skill_ids" in updates and payload.default_skill_ids is not None:
            merged_cfg["default_skill_ids"] = list(payload.default_skill_ids)
        if "target_duration_s" in updates:
            merged_cfg["target_duration_s"] = (
                int(payload.target_duration_s) if payload.target_duration_s is not None else None
            )
        if "template_episode_id" in updates:
            merged_cfg["template_episode_id"] = payload.template_episode_id
        if "broadcast_packaging" in updates:
            merged_cfg["broadcast_packaging"] = (
                payload.broadcast_packaging.model_dump(mode="json")
                if payload.broadcast_packaging is not None
                else None
            )
        row.radio_config_json = merged_cfg
    row.updated_at = _utc_now()
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return await _project_row_to_dto(session, row)


@router.post("/{project_id}/cover", response_model=Project)
async def upload_project_cover(
    project_id: str,
    file: UploadFile = File(...),
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Project:
    """Upload a custom project cover image (<=5MB), resizing to WebP when Pillow is available."""
    row = await session.get(ProjectRow, project_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles={"producer"})

    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="封面文件不能为空")
    if len(raw) > _MAX_COVER_BYTES:
        raise HTTPException(status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, detail="封面图片大小不能超过 5MB")

    ct = (file.content_type or "").lower().split(";")[0].strip()
    ext = Path(file.filename or "").suffix.lower()
    if ct in _CONTENT_TYPE_EXT:
        ext = _CONTENT_TYPE_EXT[ct]
    if ext not in _COVER_MIME_MAP:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="仅支持 JPG / PNG / WebP / GIF 格式封面")

    out_bytes = raw
    out_ext = ext
    out_mime = _COVER_MIME_MAP[ext]
    try:
        from PIL import Image  # type: ignore

        with Image.open(io.BytesIO(raw)) as img:
            if img.mode not in ("RGB", "RGBA"):
                img = img.convert("RGB")
            img.thumbnail((800, 800))
            buf = io.BytesIO()
            img.save(buf, format="WEBP", quality=88)
            out_bytes = buf.getvalue()
            out_ext = ".webp"
            out_mime = "image/webp"
    except ImportError:
        pass
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"无法解析封面图片: {exc}") from exc

    key = f"projects/{project_id}/cover{out_ext}"
    await storage.upload_bytes(key, out_bytes, content_type=out_mime)
    row.cover_s3_key = key
    row.updated_at = _utc_now()
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return await _project_row_to_dto(session, row)


@router.get("/{project_id}/cover")
async def get_project_cover(
    project_id: str,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Response:
    """Serve project cover image from RustFS with long-lived browser caching."""
    row = await session.get(ProjectRow, project_id)
    if row is None or not row.cover_s3_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Cover not found")
    await require_project_access(session, project_id, user)
    try:
        data = await storage.download_bytes(row.cover_s3_key)
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Cover file missing") from exc
    ext = Path(row.cover_s3_key).suffix.lower()
    mime = _COVER_MIME_MAP.get(ext, "image/webp")
    return Response(
        content=data,
        media_type=mime,
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.delete("/{project_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_project(
    project_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_roles("admin", "producer")),
) -> Response:
    row = await session.get(ProjectRow, project_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles={"producer"})
    deleted_title = row.title
    deleted_mode = row.mode
    await session.delete(row)
    record_audit_log(
        session,
        user=user,
        action="project.delete",
        resource_type="project",
        resource_id=project_id,
        detail={"title": deleted_title, "mode": deleted_mode},
    )
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{project_id}/episodes", response_model=Episode, status_code=status.HTTP_201_CREATED)
async def create_episode(
    project_id: str,
    payload: EpisodeCreateRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Episode:
    proj = await session.get(ProjectRow, project_id)
    if proj is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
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


@router.post("/{project_id}/episodes/{episode_id}/set-template", response_model=Project)
async def set_project_template_episode(
    project_id: str,
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Project:
    """Designate an episode as the reusable show template for daily/recurring cloning."""
    proj = await session.get(ProjectRow, project_id)
    if proj is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles={"producer"})
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    merged = dict(proj.radio_config_json or {})
    merged["template_episode_id"] = episode_id
    proj.radio_config_json = merged
    proj.updated_at = _utc_now()
    session.add(proj)
    await session.commit()
    await session.refresh(proj)
    return await _project_row_to_dto(session, proj)


@router.post("/{project_id}/episodes/clone", status_code=status.HTTP_201_CREATED)
async def clone_episode_from_template(
    project_id: str,
    payload: CloneEpisodeRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """Clone a new episode from the show template or latest episode, inheriting structure, skills, audio slots & packaging."""
    import copy

    proj = await session.get(ProjectRow, project_id)
    if proj is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)

    rcfg = dict(proj.radio_config_json or {})
    src_ep: EpisodeRow | None = None
    if payload.source_episode_id:
        cand = await session.get(EpisodeRow, payload.source_episode_id)
        if cand is not None and cand.project_id == project_id:
            src_ep = cand
    if src_ep is None and rcfg.get("template_episode_id"):
        cand = await session.get(EpisodeRow, str(rcfg["template_episode_id"]))
        if cand is not None and cand.project_id == project_id:
            src_ep = cand
    if src_ep is None:
        latest_stmt = (
            select(EpisodeRow)
            .where(EpisodeRow.project_id == project_id)
            .order_by(EpisodeRow.episode_number.desc(), EpisodeRow.created_at.desc())
            .limit(1)
        )
        src_ep = (await session.execute(latest_stmt)).scalars().first()
    if src_ep is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="暂无可克隆的源剧集")

    max_stmt = select(func.coalesce(func.max(EpisodeRow.episode_number), 0)).where(
        EpisodeRow.project_id == project_id
    )
    next_ep_num = int((await session.execute(max_stmt)).scalar_one()) + 1
    new_ep_id = f"ep-{uuid.uuid4().hex[:10]}"
    inherited_summary: list[str] = ["角色圣经与主播音色绑定（项目级共享）"]

    new_script_json: dict[str, Any] | None = None
    if payload.inherit_script_structure and isinstance(src_ep.script_ir_json, dict):
        copied_ir = copy.deepcopy(src_ep.script_ir_json)
        copied_ir["episode_id"] = new_ep_id
        copied_ir["version"] = 1
        slot_cnt = 0
        skill_cnt = 0
        for sc in copied_ir.get("scenes") or []:
            if not isinstance(sc, dict):
                continue
            skill_cnt += len(sc.get("attached_skill_ids") or [])
            if sc.get("scene_kind") == "audio_slot":
                slot_cnt += 1
                continue
            sc["is_dirty"] = False
            if payload.clear_dialogue_takes:
                for ln in sc.get("lines") or []:
                    if isinstance(ln, dict):
                        ln["takes"] = []
                        ln["active_take_id"] = None
                        ln["qa_report"] = None
        new_script_json = copied_ir
        inherited_summary.append(
            f"串联单结构 {len(copied_ir.get('scenes') or [])} 环节（含 {slot_cnt} 个固定音频环节，Skill 引用 {skill_cnt} 处）"
        )

    new_timeline_json: dict[str, Any] | None = None
    if payload.inherit_packaging_tracks and isinstance(src_ep.timeline_json, dict):
        copied_tl = copy.deepcopy(src_ep.timeline_json)
        copied_tl["episode_id"] = new_ep_id
        kept_clips = 0
        for tr in copied_tl.get("tracks") or []:
            if not isinstance(tr, dict):
                continue
            tt = str(tr.get("track_type") or "")
            raw_clips = list(tr.get("clips") or [])
            if tt in {"bgm", "room_tone"}:
                tr["clips"] = raw_clips
                kept_clips += len(raw_clips)
            else:
                kept = [
                    cl
                    for cl in raw_clips
                    if isinstance(cl, dict) and str(cl.get("source_node_id") or "").startswith("pkg-")
                ]
                tr["clips"] = kept
                kept_clips += len(kept)
        new_timeline_json = copied_tl
        inherited_summary.append(f"固定包装/垫乐/底噪轨道片段 {kept_clips} 个（已清空旧对白片段）")

    now = _utc_now()
    new_ep = EpisodeRow(
        episode_id=new_ep_id,
        project_id=project_id,
        title=payload.title.strip() or f"第 {next_ep_num} 期",
        episode_number=next_ep_num,
        review_stage=ReviewStage.DRAFT.value,
        script_ir_json=new_script_json,
        canvas_graph_json=None,
        timeline_json=new_timeline_json,
        created_at=now,
        updated_at=now,
    )
    proj.updated_at = now
    session.add(new_ep)
    session.add(proj)
    await session.commit()
    await session.refresh(new_ep)
    return {
        "episode": (await _episode_row_to_dto(session, new_ep)).model_dump(mode="json"),
        "cloned_from_episode_id": src_ep.episode_id,
        "inherited_summary": inherited_summary,
    }


@router.get("/{project_id}/episodes/{episode_id}", response_model=Episode)
async def get_episode(
    project_id: str,
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Episode:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    await require_project_access(session, project_id, user)
    return await _episode_row_to_dto(session, ep)


@router.patch("/{project_id}/episodes/{episode_id}", response_model=Episode)
async def update_episode(
    project_id: str,
    episode_id: str,
    payload: EpisodeUpdateRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Episode:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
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
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Response:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    await session.delete(ep)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{project_id}/episodes/{episode_id}/snapshots", response_model=list[VersionSnapshot])
async def list_episode_snapshots(
    project_id: str,
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[VersionSnapshot]:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    await require_project_access(session, project_id, user)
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
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> VersionSnapshot:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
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
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Episode:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None or ep.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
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
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[CharacterBible]:
    proj = await session.get(ProjectRow, project_id)
    if proj is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user)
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
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> CharacterBible:
    proj = await session.get(ProjectRow, project_id)
    if proj is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Project '{project_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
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
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> CharacterBible:
    row = await session.get(CharacterBibleRow, character_id)
    if row is None or row.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Character '{character_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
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
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Response:
    row = await session.get(CharacterBibleRow, character_id)
    if row is None or row.project_id != project_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Character '{character_id}' not found")
    await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    await session.delete(row)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
