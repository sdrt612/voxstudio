from __future__ import annotations

import json
import uuid
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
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
from ..models.tables import MediaAssetRow
from ..plugins.pipeline import media_row_to_dto, persist_media_asset_row, pull_audio_bytes
from ..plugins.registry import PluginNotFoundError, PluginRegistryService
from ..services.storage import StorageBackend

router = APIRouter(prefix="/api/v1/media", tags=["media"])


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


class MediaAssetUpdateRequest(BaseModel):
    name: str | None = None
    voice_rights: VoiceRightsMetadata | None = None
    copyright: CopyrightMetadata | None = None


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
    if needle in str(vr.get("licensor", "")).lower():
        return True
    return False


@router.get("", response_model=list[MediaAsset])
async def list_media_assets(
    kind: AssetKind | None = Query(default=None),
    project_id: str | None = Query(default=None),
    q: str | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    session: AsyncSession = Depends(get_db_session),
) -> list[MediaAsset]:
    stmt = select(MediaAssetRow)
    if kind is not None:
        stmt = stmt.where(MediaAssetRow.kind == kind.value)
    if project_id is not None:
        stmt = stmt.where(MediaAssetRow.project_id == project_id)
    stmt = stmt.order_by(MediaAssetRow.created_at.desc())
    rows = (await session.execute(stmt)).scalars().all()
    if q:
        rows = [r for r in rows if _matches_query(r, q)]
    return [media_row_to_dto(r) for r in rows[:limit]]


@router.post("/search")
async def search_media_unified(
    payload: UnifiedMediaSearchRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> dict[str, Any]:
    local_assets: list[dict[str, Any]] = []
    if payload.include_local:
        stmt = select(MediaAssetRow)
        if payload.kinds:
            stmt = stmt.where(MediaAssetRow.kind.in_([k.value for k in payload.kinds]))
        if payload.project_id is not None:
            stmt = stmt.where(MediaAssetRow.project_id == payload.project_id)
        stmt = stmt.order_by(MediaAssetRow.created_at.desc())
        rows = (await session.execute(stmt)).scalars().all()
        if payload.query.strip():
            rows = [r for r in rows if _matches_query(r, payload.query)]
        local_assets = [media_row_to_dto(r).model_dump(mode="json") for r in rows[: payload.limit]]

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
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
) -> MediaAsset:
    try:
        raw = await pull_audio_bytes(audio_url=payload.audio_url, audio_b64=payload.audio_b64)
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
        await persist_media_asset_row(session, asset)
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
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
) -> MediaAsset:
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
    await persist_media_asset_row(session, asset)
    return asset


@router.post("/ingest/video", response_model=MediaAsset, status_code=status.HTTP_201_CREATED)
async def ingest_video_upload(
    file: UploadFile = File(...),
    name: str | None = Form(default=None),
    project_id: str | None = Form(default=None),
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
) -> MediaAsset:
    """Store a reference video in RustFS for frame-accurate <video> timeline sync."""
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


@router.get("/{asset_id}/stream/video")
async def stream_media_video(
    asset_id: str,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
) -> Response:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None or row.kind != AssetKind.VIDEO.value:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Video '{asset_id}' not found")
    data = await storage.download_bytes(row.master_s3_key)
    media_type = "video/webm" if row.master_s3_key.lower().endswith(".webm") else "video/mp4"
    return Response(
        content=data,
        media_type=media_type,
        headers={
            "Accept-Ranges": "bytes",
            "Cache-Control": "public, max-age=3600",
        },
    )


@router.get("/{asset_id}", response_model=MediaAsset)
async def get_media_asset(
    asset_id: str,
    session: AsyncSession = Depends(get_db_session),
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
) -> MediaAsset:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Asset '{asset_id}' not found")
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
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return media_row_to_dto(row)


@router.delete("/{asset_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_media_asset(
    asset_id: str,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
) -> Response:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Asset '{asset_id}' not found")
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
) -> PeaksData:
    row = await session.get(MediaAssetRow, asset_id)
    if row is None or not row.peaks_s3_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Peaks for '{asset_id}' not found")
    raw = await storage.download_bytes(row.peaks_s3_key)
    return PeaksData.model_validate(json.loads(raw.decode("utf-8")))


@router.get("/{asset_id}/urls")
async def get_media_urls(
    asset_id: str,
    expires_in_s: int = 3600,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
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
        "peaks_url": (
            await storage.generate_presigned_url(row.peaks_s3_key, expires_in_s=expires_in_s)
            if row.peaks_s3_key
            else None
        ),
    }
