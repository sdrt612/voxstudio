from __future__ import annotations

import json
import re
import time
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

import httpx

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    AssetContentTags,
    AssetKind,
    CopyrightMetadata,
    MediaAsset,
    MediaSearchHit,
    PeaksData,
    PluginCapability,
    VoiceRightsMetadata,
)
from vox_media_worker import ingest_audio_asset

from ..core.database import yield_session
from ..core.security import (
    PROJECT_EDIT_ROLES,
    PROJECT_EXPORT_MASTER_ROLES,
    AuthenticatedUser,
    decrypt_secret,
    get_optional_user,
    get_user_group_ids,
    is_system_admin,
    record_audit_log,
    require_creator_role,
    require_project_access,
    resolve_project_role,
    validate_external_url,
)
from ..models.tables import MediaAssetRow, PluginConfigRow, PluginUsageLogRow
from ..plugins.pipeline import media_row_to_dto, persist_media_asset_row, pull_audio_bytes
from ..plugins.registry import PluginNotFoundError, PluginRegistryService
from ..services.embeddings import persist_asset_embedding, search_media_semantic
from ..services.media_tagging import (
    build_asset_content_tags,
    merge_asset_content_tags,
    tags_to_search_tokens,
)
from ..services.storage import StorageBackend

router = APIRouter(prefix="/api/v1/media", tags=["media"])

_RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage


def get_registry(request: Request) -> PluginRegistryService:
    return request.app.state.plugin_registry


class MediaIngestRequest(BaseModel):
    name: str
    kind: AssetKind = AssetKind.DIALOGUE_TAKE
    project_id: str | None = None
    audio_b64: str | None = None
    audio_url: str | None = None
    input_ext: str = ".wav"
    samples_per_pixel: int = 512
    voice_rights: VoiceRightsMetadata | None = None
    copyright: CopyrightMetadata | None = None
    content_tags: AssetContentTags | None = None
    summary: str | None = None
    tags: list[str] = Field(default_factory=list)
    reusable: bool | None = None


class MediaAssetUpdateRequest(BaseModel):
    name: str | None = None
    voice_rights: VoiceRightsMetadata | None = None
    copyright: CopyrightMetadata | None = None
    content_tags: AssetContentTags | None = None


class UnifiedMediaSearchRequest(BaseModel):
    query: str = ""
    kinds: list[AssetKind] = Field(default_factory=list)
    mood: str | None = None
    limit: int = Field(default=20, ge=1, le=100)
    plugin_id: str | None = None
    include_local: bool = True
    project_id: str | None = None


def _matches_query(row: MediaAssetRow, q: str) -> bool:
    needle = q.strip().lower()
    if not needle:
        return True
    if needle in row.name.lower():
        return True
    cp = row.copyright_json or {}
    tags = cp.get("tags", [])
    if any(needle in str(t).lower() for t in tags):
        return True
    if needle in str(cp.get("source", "")).lower():
        return True
    vr = row.voice_rights_json or {}
    if vr and any(needle in str(vr.get("licensor", "")).lower() for _ in (0,)):
        return True
    for tok in tags_to_search_tokens(row.content_tags_json):
        if needle in tok.lower():
            return True
    return False


def _matches_tag(row: MediaAssetRow, tag: str) -> bool:
    needle = tag.strip().lower()
    if not needle:
        return True
    for tok in tags_to_search_tokens(row.content_tags_json):
        if needle in tok.lower():
            return True
    cp = row.copyright_json or {}
    return any(needle in str(t).lower() for t in cp.get("tags", []))


def _parse_http_range(range_header: str, total_size: int) -> tuple[int, int] | None:
    if total_size <= 0:
        return None
    m = _RANGE_RE.match(range_header.strip())
    if not m:
        return None
    start_s, end_s = m.group(1), m.group(2)
    if not start_s and not end_s:
        return None
    if not start_s:
        suffix = int(end_s)
        if suffix <= 0:
            return None
        start = max(0, total_size - suffix)
        end = total_size - 1
        return start, end
    start = int(start_s)
    end = int(end_s) if end_s else total_size - 1
    if start >= total_size or start > end:
        return None
    return start, min(end, total_size - 1)


@router.get("")
async def list_media_assets(
    kind: AssetKind | None = Query(default=None),
    project_id: str | None = Query(default=None),
    q: str | None = Query(default=None),
    tag: str | None = Query(default=None),
    reusable_only: bool = Query(default=False),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    stmt = select(MediaAssetRow)
    if kind is not None:
        stmt = stmt.where(MediaAssetRow.kind == kind.value)
    if project_id is not None:
        stmt = stmt.where(MediaAssetRow.project_id == project_id)
    stmt = stmt.order_by(MediaAssetRow.created_at.desc())
    rows = (await session.execute(stmt)).scalars().all()
    if current_user is not None and not is_system_admin(current_user):
        gids = set(await get_user_group_ids(session, current_user.user_id))
        visible: list[MediaAssetRow] = []
        for r in rows:
            vis = r.visibility or "group"
            if vis == "public" or not r.owner_id or r.owner_id == current_user.user_id:
                visible.append(r)
            elif vis == "group" and (not r.group_id or r.group_id in gids):
                visible.append(r)
        rows = visible
    if reusable_only:
        rows = [
            r
            for r in rows
            if bool((r.content_tags_json or {}).get("reusable"))
            or r.kind in {AssetKind.BGM.value, AssetKind.SFX.value, AssetKind.ROOM_TONE.value, AssetKind.VOICE_MASTER.value}
        ]
    if tag:
        rows = [r for r in rows if _matches_tag(r, tag)]
    if q:
        rows = [r for r in rows if _matches_query(r, q)]
    sliced = rows[offset : offset + limit]
    return [
        {
            **media_row_to_dto(r).model_dump(mode="json"),
            "visibility": r.visibility or "group",
            "owner_id": r.owner_id,
            "group_id": r.group_id,
        }
        for r in sliced
    ]


@router.get("/tags/summary")
async def list_media_tags_summary(
    kind: AssetKind | None = Query(default=None),
    project_id: str | None = Query(default=None),
    reusable_only: bool = Query(default=False),
    limit: int = Query(default=40, ge=1, le=200),
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    """Return top content tags across all assets for cross-project discovery & filtering."""
    stmt = select(MediaAssetRow)
    if kind is not None:
        stmt = stmt.where(MediaAssetRow.kind == kind.value)
    if project_id is not None:
        stmt = stmt.where(MediaAssetRow.project_id == project_id)
    rows = (await session.execute(stmt)).scalars().all()
    if reusable_only:
        rows = [
            r
            for r in rows
            if bool((r.content_tags_json or {}).get("reusable"))
            or r.kind in {AssetKind.BGM.value, AssetKind.SFX.value, AssetKind.ROOM_TONE.value, AssetKind.VOICE_MASTER.value}
        ]
    counts: dict[str, int] = {}
    mood_counts: dict[str, int] = {}
    scene_counts: dict[str, int] = {}
    usage_counts: dict[str, int] = {}
    reusable_cnt = 0
    for r in rows:
        ct = r.content_tags_json or {}
        if not isinstance(ct, dict):
            continue
        if bool(ct.get("reusable")) or r.kind in {
            AssetKind.BGM.value,
            AssetKind.SFX.value,
            AssetKind.ROOM_TONE.value,
            AssetKind.VOICE_MASTER.value,
        }:
            reusable_cnt += 1
        seen_row: set[str] = set()
        for bucket in ("moods", "scenes", "instruments_or_elements", "usage_hints", "characters", "keywords"):
            arr = ct.get(bucket)
            if not isinstance(arr, list):
                continue
            target_map = (
                mood_counts
                if bucket == "moods"
                else scene_counts
                if bucket == "scenes"
                else usage_counts
                if bucket == "usage_hints"
                else None
            )
            for val in arr:
                s = str(val or "").strip()
                if not s or len(s) > 20:
                    continue
                if target_map is not None:
                    target_map[s] = target_map.get(s, 0) + 1
                if s in seen_row:
                    continue
                seen_row.add(s)
                counts[s] = counts.get(s, 0) + 1

    def _top(m: dict[str, int]) -> list[dict[str, Any]]:
        return [{"tag": k, "count": v} for k, v in sorted(m.items(), key=lambda kv: (-kv[1], kv[0]))[:limit]]

    return {
        "total_assets": len(rows),
        "reusable_assets": reusable_cnt,
        "tags": _top(counts),
        "moods": _top(mood_counts),
        "scenes": _top(scene_counts),
        "usage_hints": _top(usage_counts),
    }


class MediaVisibilityRequest(BaseModel):
    visibility: Literal["private", "group", "public"]
    group_id: str | None = None


@router.patch("/{asset_id}/visibility")
async def update_media_visibility(
    asset_id: str,
    payload: MediaVisibilityRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Asset '{asset_id}' not found")
    if (
        current_user is not None
        and not is_system_admin(current_user)
        and row.owner_id
        and row.owner_id != current_user.user_id
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅资产所有者或平台管理员可调整可见范围")
    row.visibility = payload.visibility
    if payload.group_id is not None:
        row.group_id = payload.group_id
    session.add(row)
    record_audit_log(
        session,
        user=current_user,
        action="media.visibility.update",
        resource_type="media_asset",
        resource_id=asset_id,
        detail={"visibility": row.visibility, "group_id": row.group_id},
    )
    await session.commit()
    return {
        "media_asset_id": row.media_asset_id,
        "visibility": row.visibility,
        "owner_id": row.owner_id,
        "group_id": row.group_id,
    }


@router.post("/search")
async def search_media_unified(
    payload: UnifiedMediaSearchRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    local_assets: list[dict[str, Any]] = []
    if payload.include_local:
        scored = await search_media_semantic(
            session,
            payload.query,
            kinds=[k.value for k in payload.kinds] if payload.kinds else None,
            project_id=payload.project_id,
            limit=payload.limit,
        )
        local_assets = [
            {**media_row_to_dto(r).model_dump(mode="json"), "similarity_score": score}
            for r, score in scored
        ]

    plugin_hits: list[dict[str, Any]] = []
    selected_plugin_id: str | None = None
    try:
        selected_plugin_id, res = await registry.invoke(
            session=session,
            capability=PluginCapability.MEDIA_SEARCH,
            payload={
                "query": payload.query,
                "kinds": [k.value for k in payload.kinds],
                "mood": payload.mood,
                "limit": payload.limit,
            },
            plugin_id=payload.plugin_id,
            project_id=payload.project_id,
        )
        plugin_hits = [
            MediaSearchHit.model_validate(h).model_dump(mode="json")
            for h in res.get("hits", [])
        ]
    except PluginNotFoundError:
        selected_plugin_id = None

    return {
        "local_assets": local_assets,
        "plugin_hits": plugin_hits,
        "plugin_id": selected_plugin_id,
    }


@router.post("/ingest", response_model=MediaAsset, status_code=status.HTTP_201_CREATED)
async def ingest_media(
    payload: MediaIngestRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    current_user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> MediaAsset:
    if payload.project_id:
        await require_project_access(session, payload.project_id, current_user, allowed_roles=PROJECT_EDIT_ROLES)
    try:
        cfg = request.app.state.settings
        raw = await pull_audio_bytes(
            audio_url=payload.audio_url,
            audio_b64=payload.audio_b64,
            allow_private_urls=cfg.allow_private_plugin_urls,
            allowed_hosts=cfg.ssrf_allowlist(),
        )
        asset_id = f"asset-{uuid.uuid4().hex[:12]}"
        asset = await ingest_audio_asset(
            raw,
            storage,
            asset_id=asset_id,
            name=payload.name,
            kind=payload.kind,
            project_id=payload.project_id,
            input_ext=payload.input_ext,
            samples_per_pixel=payload.samples_per_pixel,
            voice_rights=payload.voice_rights,
            copyright=payload.copyright,
        )
        base_tags = build_asset_content_tags(
            name=payload.name,
            kind=payload.kind,
            text=payload.summary or "",
            duration_ms=asset.duration_ms,
            source_engine=(payload.copyright.source if payload.copyright else "api-ingest"),
            extra_tags=payload.tags,
            reusable=payload.reusable,
        )
        if payload.content_tags is not None:
            asset.content_tags = merge_asset_content_tags(
                base_tags,
                summary=payload.content_tags.summary or None,
                category=payload.content_tags.category or None,
                moods=payload.content_tags.moods,
                scenes=payload.content_tags.scenes,
                characters=payload.content_tags.characters,
                instruments_or_elements=payload.content_tags.instruments_or_elements,
                usage_hints=payload.content_tags.usage_hints,
                source_engine=payload.content_tags.source_engine or None,
                keywords=payload.content_tags.keywords,
                reusable=payload.content_tags.reusable,
            )
        else:
            asset.content_tags = base_tags
        await persist_media_asset_row(session, asset)
        row = await session.get(MediaAssetRow, asset_id)
        if row is not None and current_user is not None:
            row.owner_id = current_user.user_id
            gids = await get_user_group_ids(session, current_user.user_id)
            row.group_id = gids[0] if gids else "grp-default"
            session.add(row)
            await session.commit()
        return asset
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc


@router.post("/ingest/upload", response_model=MediaAsset, status_code=status.HTTP_201_CREATED)
async def ingest_media_upload(
    file: UploadFile = File(...),
    name: str | None = Form(default=None),
    kind: AssetKind = Form(default=AssetKind.DIALOGUE_TAKE),
    project_id: str | None = Form(default=None),
    summary: str | None = Form(default=None),
    tags: str | None = Form(default=None),
    moods: str | None = Form(default=None),
    scenes: str | None = Form(default=None),
    usage_hints: str | None = Form(default=None),
    reusable: bool | None = Form(default=None),
    source_engine: str | None = Form(default=None),
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    current_user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> MediaAsset:
    if project_id:
        await require_project_access(session, project_id, current_user, allowed_roles=PROJECT_EDIT_ROLES)
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Uploaded file is empty")
    ext = Path(file.filename or "audio.wav").suffix or ".wav"
    asset_name = name or Path(file.filename or "audio").stem
    asset_id = f"asset-{uuid.uuid4().hex[:12]}"
    asset = await ingest_audio_asset(
        raw,
        storage,
        asset_id=asset_id,
        name=asset_name,
        kind=kind,
        project_id=project_id,
        input_ext=ext,
    )

    def _split_csv(val: str | None) -> list[str]:
        if not val:
            return []
        return [s.strip() for s in re.split(r"[,，、;；\s]+", val) if s.strip()]

    base_tags = build_asset_content_tags(
        name=asset_name,
        kind=kind,
        text=(summary or "").strip(),
        duration_ms=asset.duration_ms,
        source_engine=(source_engine or "user-upload").strip(),
        extra_tags=_split_csv(tags),
        reusable=reusable,
    )
    asset.content_tags = merge_asset_content_tags(
        base_tags,
        summary=(summary or "").strip() or None,
        moods=_split_csv(moods),
        scenes=_split_csv(scenes),
        usage_hints=_split_csv(usage_hints),
        keywords=_split_csv(tags),
        reusable=reusable,
    )
    await persist_media_asset_row(session, asset)
    return asset


@router.post("/ingest/video", response_model=MediaAsset, status_code=status.HTTP_201_CREATED)
async def ingest_video_upload(
    file: UploadFile = File(...),
    name: str | None = Form(default=None),
    project_id: str | None = Form(default=None),
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    current_user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> MediaAsset:
    """Store a reference video in RustFS for frame-accurate <video> timeline sync."""
    if project_id:
        await require_project_access(session, project_id, current_user, allowed_roles=PROJECT_EDIT_ROLES)
    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Uploaded video is empty")
    ext = (Path(file.filename or "video.mp4").suffix or ".mp4").lower()
    content_type = "video/webm" if ext == ".webm" else "video/mp4"
    asset_id = f"vid-{uuid.uuid4().hex[:12]}"
    prefix = f"projects/{project_id}/videos" if project_id else "library/videos"
    key = f"{prefix}/{asset_id}{ext}"
    await storage.upload_bytes(key, raw, content_type=content_type)
    asset = MediaAsset(
        media_asset_id=asset_id,
        project_id=project_id,
        name=name or Path(file.filename or "video").stem,
        kind=AssetKind.VIDEO,
        master_s3_key=key,
        preview_s3_key=key,
        peaks_s3_key=None,
        duration_ms=0,
        sample_rate=48000,
        bit_depth=24,
        channels=2,
    )
    await persist_media_asset_row(session, asset)
    return asset


class GenerateMusicMediaRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    duration_s: int = Field(default=60, ge=30, le=360)
    name: str | None = None
    project_id: str | None = None
    episode_id: str | None = None
    plugin_id: str = "jimeng-seed-music"
    credit_ceiling: int | None = Field(default=None, ge=1)


@router.post("/generate-music", response_model=MediaAsset, status_code=status.HTTP_201_CREATED)
async def generate_music_media(
    payload: GenerateMusicMediaRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    registry: PluginRegistryService = Depends(get_registry),
    current_user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> MediaAsset:
    """Invoke SeedMusic 1.0 Preview via Jimeng CLI bridge and ingest dual-stream BGM into RustFS."""
    if payload.project_id:
        await require_project_access(session, payload.project_id, current_user, allowed_roles=PROJECT_EDIT_ROLES)
    await registry.seed_builtin_presets(session)
    plugin_row = await session.get(PluginConfigRow, payload.plugin_id)
    if plugin_row is None or not plugin_row.endpoint_url:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Music generation plugin '{payload.plugin_id}' not configured",
        )
    if not plugin_row.enabled:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Music generation plugin '{payload.plugin_id}' is disabled; enable it in /plugins first",
        )

    cfg = request.app.state.settings
    try:
        endpoint = validate_external_url(
            plugin_row.endpoint_url,
            allow_private=cfg.allow_private_plugin_urls,
            allowed_hosts=cfg.ssrf_allowlist(),
        ).rstrip("/")
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc

    headers: dict[str, str] = {"Content-Type": "application/json"}
    if plugin_row.api_key:
        token = decrypt_secret(plugin_row.api_key, cfg.plugin_secret_key)
        if token:
            headers[plugin_row.auth_header or "Authorization"] = (
                f"Bearer {token}"
                if (plugin_row.auth_header or "Authorization").lower() == "authorization"
                and not token.lower().startswith("bearer ")
                else token
            )

    extra = dict(plugin_row.extra_config_json or {})
    ceiling = payload.credit_ceiling or int(extra.get("max_credits_music") or 100)
    t0 = time.monotonic()
    try:
        async with httpx.AsyncClient(timeout=max(60.0, float(plugin_row.timeout_s or 360.0))) as client:
            resp = await client.post(
                f"{endpoint}/generate-music",
                json={
                    "prompt": payload.prompt.strip(),
                    "duration_s": max(30, min(360, int(payload.duration_s))),
                    "title": payload.name or f"SeedMusic {payload.duration_s}s",
                    "credit_ceiling": ceiling,
                },
                headers=headers,
            )
            if resp.status_code >= 400:
                raise HTTPException(status_code=resp.status_code, detail=resp.text[:500])
            data = resp.json()
    except HTTPException:
        raise
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc

    raw = await pull_audio_bytes(
        audio_url=data.get("audio_url"),
        audio_b64=data.get("audio_b64"),
        allow_private_urls=cfg.allow_private_plugin_urls,
        allowed_hosts=cfg.ssrf_allowlist(),
    )
    asset_id = f"asset-{uuid.uuid4().hex[:12]}"
    asset = await ingest_audio_asset(
        raw,
        storage,
        asset_id=asset_id,
        name=payload.name or f"SeedMusic_{payload.duration_s}s_{asset_id[-4:]}",
        kind=AssetKind.BGM,
        project_id=payload.project_id,
        input_ext=".wav",
        copyright=CopyrightMetadata(
            source=payload.plugin_id,
            license_type="ai_generated",
            attribution="Jimeng SeedMusic 1.0 Preview",
            commercial_allowed=True,
            tags=["seed_music_1.0", "bgm"],
        ),
    )
    asset.content_tags = build_asset_content_tags(
        name=asset.name,
        kind=AssetKind.BGM,
        prompt=payload.prompt,
        duration_ms=asset.duration_ms,
        source_engine=payload.plugin_id,
        extra_tags=["seed_music_1.0", "ai_generated"],
        reusable=True,
    )
    await persist_media_asset_row(session, asset)

    session.add(
        PluginUsageLogRow(
            plugin_id=payload.plugin_id,
            capability=PluginCapability.MEDIA_SEARCH.value,
            project_id=payload.project_id,
            duration_ms=int((time.monotonic() - t0) * 1000),
            audio_duration_ms=int(asset.duration_ms or 0),
            estimated_cost_usd=0.0,
            status="succeeded",
            created_at=datetime.now(UTC),
        )
    )
    await session.commit()
    return asset


@router.get("/{asset_id}/stream/video")
async def stream_media_video(
    asset_id: str,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Response:
    """Stream reference video using true HTTP 206 Partial Content Range requests."""
    row = await session.get(MediaAssetRow, asset_id)
    if row is None or row.kind != AssetKind.VIDEO.value:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Video '{asset_id}' not found")

    meta = await storage.head_object(row.master_s3_key)
    total_size = int(meta["size"])
    media_type = "video/webm" if row.master_s3_key.lower().endswith(".webm") else "video/mp4"
    range_header = request.headers.get("range") or request.headers.get("Range")

    if range_header:
        parsed = _parse_http_range(range_header, total_size)
        if parsed is None:
            return Response(
                status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
                headers={"Content-Range": f"bytes */{total_size}", "Accept-Ranges": "bytes"},
            )
        start, end = parsed
        length = end - start + 1
        return StreamingResponse(
            storage.stream_byte_range(row.master_s3_key, start, end),
            status_code=status.HTTP_206_PARTIAL_CONTENT,
            media_type=media_type,
            headers={
                "Accept-Ranges": "bytes",
                "Content-Range": f"bytes {start}-{end}/{total_size}",
                "Content-Length": str(length),
                "Cache-Control": "public, max-age=3600",
            },
        )

    end_all = max(0, total_size - 1)
    return StreamingResponse(
        storage.stream_byte_range(row.master_s3_key, 0, end_all),
        status_code=status.HTTP_200_OK,
        media_type=media_type,
        headers={
            "Accept-Ranges": "bytes",
            "Content-Length": str(total_size),
            "Cache-Control": "public, max-age=3600",
        },
    )


@router.get("/{asset_id}", response_model=MediaAsset)
async def get_media_asset(
    asset_id: str,
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> MediaAsset:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Asset '{asset_id}' not found")
    return media_row_to_dto(row)


@router.patch("/{asset_id}", response_model=MediaAsset)
async def update_media_asset(
    asset_id: str,
    payload: MediaAssetUpdateRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> MediaAsset:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Asset '{asset_id}' not found")
    if row.project_id:
        await require_project_access(session, row.project_id, current_user, allowed_roles=PROJECT_EDIT_ROLES)
    updates = payload.model_dump(exclude_unset=True)
    if "name" in updates and updates["name"] is not None:
        row.name = updates["name"]
    if "voice_rights" in updates:
        row.voice_rights_json = (
            payload.voice_rights.model_dump(mode="json") if payload.voice_rights is not None else None
        )
    if "copyright" in updates:
        row.copyright_json = (
            payload.copyright.model_dump(mode="json") if payload.copyright is not None else None
        )
    if "content_tags" in updates:
        row.content_tags_json = (
            payload.content_tags.model_dump(mode="json") if payload.content_tags is not None else None
        )
    session.add(row)
    await session.flush()
    await persist_asset_embedding(session, row)
    await session.commit()
    await session.refresh(row)
    return media_row_to_dto(row)


@router.delete("/{asset_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_media_asset(
    asset_id: str,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    current_user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Response:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Asset '{asset_id}' not found")
    if current_user is not None and not is_system_admin(current_user):
        is_owner = bool(row.owner_id and row.owner_id == current_user.user_id)
        is_proj_producer = False
        if row.project_id:
            is_proj_producer = (await resolve_project_role(session, row.project_id, current_user)) == "producer"
        if not (is_owner or is_proj_producer):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="仅资产所有者、项目制片人或平台管理员可删除该媒资",
            )
    for key in (row.master_s3_key, row.preview_s3_key, row.peaks_s3_key):
        if key:
            try:
                await storage.delete_object(key)
            except Exception:
                pass
    await session.delete(row)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{asset_id}/stream/preview")
async def stream_media_preview_opus(
    asset_id: str,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Response:
    """Stream lightweight preview.opus to browser (never master.wav)."""
    row = await session.get(MediaAssetRow, asset_id)
    if row is None or not row.preview_s3_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Preview stream for '{asset_id}' not found")
    opus_bytes = await storage.download_bytes(row.preview_s3_key)
    return Response(
        content=opus_bytes,
        media_type="audio/ogg",
        headers={
            "Cache-Control": "public, max-age=3600",
            "Accept-Ranges": "bytes",
            "Content-Disposition": f'inline; filename="{asset_id}.opus"',
        },
    )


@router.get("/{asset_id}/peaks", response_model=PeaksData)
async def get_media_peaks(
    asset_id: str,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> PeaksData:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None or not row.peaks_s3_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Peaks for '{asset_id}' not found")
    raw = await storage.download_bytes(row.peaks_s3_key)
    return PeaksData.model_validate(json.loads(raw.decode("utf-8")))


@router.get("/{asset_id}/download")
async def download_media_asset(
    asset_id: str,
    format: Literal["wav", "opus"] = Query(default="wav"),
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Response:
    """Stream lossless master.wav or lightweight preview.opus as a downloadable attachment."""
    row = await session.get(MediaAssetRow, asset_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Asset '{asset_id}' not found")
    if format == "wav" and row.kind == AssetKind.EXPORT_MASTER.value:
        if row.project_id:
            await require_project_access(
                session,
                row.project_id,
                current_user,
                allowed_roles=PROJECT_EXPORT_MASTER_ROLES,
            )
        elif current_user is not None and not is_system_admin(current_user) and current_user.role in {"viewer", "reviewer_1", "reviewer_2"}:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权下载无损成片母带")

    if format == "wav":
        key = row.master_s3_key
        ext = ".wav"
        media_type = "audio/wav"
    else:
        key = row.preview_s3_key
        ext = ".opus"
        media_type = "audio/ogg"

    if not key:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Requested format '{format}' not available for asset '{asset_id}'",
        )

    raw_stem = re.sub(r'[\\/:*?"<>|\r\n]+', "_", (row.name or asset_id)).strip() or asset_id
    if raw_stem.lower().endswith(ext):
        raw_stem = raw_stem[: -len(ext)]
    utf8_filename = f"{raw_stem}{ext}"
    ascii_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", raw_stem).strip("._") or asset_id
    ascii_filename = f"{ascii_stem}{ext}"
    disposition = (
        f'attachment; filename="{ascii_filename}"; '
        f"filename*=UTF-8''{quote(utf8_filename, safe='')}"
    )

    meta = await storage.head_object(key)
    total_size = int(meta.get("size", 0))
    headers = {
        "Content-Disposition": disposition,
        "Content-Length": str(total_size),
        "Cache-Control": "private, max-age=300",
    }
    if total_size == 0:
        data = await storage.download_bytes(key)
        headers["Content-Length"] = str(len(data))
        return Response(content=data, media_type=media_type, headers=headers)

    return StreamingResponse(
        storage.stream_byte_range(key, 0, total_size - 1),
        status_code=status.HTTP_200_OK,
        media_type=media_type,
        headers=headers,
    )


@router.get("/{asset_id}/urls")
async def get_media_urls(
    asset_id: str,
    expires_in_s: int = 3600,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Asset '{asset_id}' not found")
    return {
        "media_asset_id": asset_id,
        "master_url": await storage.generate_presigned_url(row.master_s3_key, expires_in_s=expires_in_s),
        "preview_url": (
            await storage.generate_presigned_url(row.preview_s3_key, expires_in_s=expires_in_s)
            if row.preview_s3_key
            else None
        ),
        "preview_stream_path": f"/api/v1/media/{asset_id}/stream/preview" if row.preview_s3_key else None,
        "wav_download_path": f"/api/v1/media/{asset_id}/download?format=wav",
        "opus_download_path": (
            f"/api/v1/media/{asset_id}/download?format=opus" if row.preview_s3_key else None
        ),
        "peaks_url": (
            await storage.generate_presigned_url(row.peaks_s3_key, expires_in_s=expires_in_s)
            if row.peaks_s3_key
            else None
        ),
    }
