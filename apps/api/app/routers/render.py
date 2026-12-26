from __future__ import annotations

import base64
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any

from pathlib import Path
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import AssetKind, EffectChainNode, PluginCapability, TimelineJSON
from vox_media_worker import ingest_audio_asset, render_timeline

from ..core.database import yield_session
from ..models.tables import MediaAssetRow, RenderJobRow
from ..plugins.pipeline import persist_media_asset_row, pull_audio_bytes
from ..plugins.registry import PluginRegistryService
from ..services.daw_export import export_daw_bundle_zip
from ..services.storage import StorageBackend

router = APIRouter(prefix="/api/v1/render", tags=["render"])


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage


def get_registry(request: Request) -> PluginRegistryService:
    return request.app.state.plugin_registry


class RenderTimelineRequest(BaseModel):
    timeline: TimelineJSON
    project_id: str | None = None
    output_name: str = "rendered_master"
    isolate_dsp: bool = False


class ExportDAWRequest(BaseModel):
    timeline: TimelineJSON
    project_title: str = "VoxStudio Project"
    project_id: str | None = None
    formats: list[str] = Field(default_factory=lambda: ["rpp", "sesx"])


async def _collect_asset_keys(session: AsyncSession, timeline: TimelineJSON) -> dict[str, str]:
    keys: dict[str, str] = {}
    for track in timeline.tracks:
        for clip in track.clips:
            aid = clip.media_asset_id
            if aid in keys:
                continue
            row = await session.get(MediaAssetRow, aid)
            if row is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail=f"Referenced MediaAsset '{aid}' not found",
                )
            keys[aid] = row.master_s3_key
    return keys


@router.post("/timeline", status_code=status.HTTP_201_CREATED)
async def render_timeline_endpoint(
    payload: RenderTimelineRequest,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    registry: PluginRegistryService = Depends(get_registry),
) -> dict[str, Any]:
    asset_keys = await _collect_asset_keys(session, payload.timeline)
    render_id = f"rnd-{uuid.uuid4().hex[:12]}"
    now = datetime.now(UTC)

    job = RenderJobRow(
        render_id=render_id,
        episode_id=payload.timeline.episode_id,
        project_id=payload.project_id,
        loudness_preset=payload.timeline.loudness_preset.value,
        status="running",
        created_at=now,
        updated_at=now,
    )
    session.add(job)
    await session.commit()

    async def _asset_loader(aid: str) -> bytes:
        return await storage.download_bytes(asset_keys[aid])

    async def _external_fx_resolver(node: EffectChainNode, in_wav: bytes, sr: int) -> bytes:
        _, fx_res = await registry.invoke(
            session=session,
            capability=PluginCapability.AUDIO_FX,
            payload={
                "effect_name": node.effect_name,
                "audio_b64": base64.b64encode(in_wav).decode("ascii"),
                "parameters": dict(node.parameters),
                "raw_state_b64": node.raw_state_b64,
                "sample_rate": sr,
            },
            plugin_id=node.plugin_id,
            project_id=payload.project_id,
        )
        return await pull_audio_bytes(
            audio_url=fx_res.get("output_audio_url"),
            audio_b64=fx_res.get("output_audio_b64"),
        )

    try:
        wav_bytes, report = await render_timeline(
            payload.timeline,
            _asset_loader,
            external_fx_resolver=_external_fx_resolver,
            isolate_dsp=payload.isolate_dsp,
        )
        output_asset_id = f"asset-{uuid.uuid4().hex[:12]}"
        media_asset = await ingest_audio_asset(
            wav_bytes,
            storage,
            asset_id=output_asset_id,
            name=payload.output_name,
            kind=AssetKind.EXPORT_MASTER,
            project_id=payload.project_id,
            input_ext=".wav",
        )
        await persist_media_asset_row(session, media_asset)

        job.status = "succeeded"
        job.output_media_asset_id = media_asset.media_asset_id
        job.report_json = report.model_dump(mode="json")
        job.updated_at = datetime.now(UTC)
        session.add(job)
        await session.commit()
        return {
            "render_id": render_id,
            "media_asset": media_asset.model_dump(mode="json"),
            "report": report.model_dump(mode="json"),
        }
    except Exception as exc:
        job.status = "failed"
        job.error_message = str(exc)
        job.updated_at = datetime.now(UTC)
        session.add(job)
        await session.commit()
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc


@router.post("/export-daw")
async def export_daw_endpoint(
    payload: ExportDAWRequest,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
) -> dict[str, Any]:
    asset_keys = await _collect_asset_keys(session, payload.timeline)
    include_rpp = "rpp" in {f.lower() for f in payload.formats}
    include_sesx = "sesx" in {f.lower() for f in payload.formats}

    async def _asset_loader(aid: str) -> bytes:
        return await storage.download_bytes(asset_keys[aid])

    zip_bytes, rpp_text, sesx_text = await export_daw_bundle_zip(
        payload.timeline,
        _asset_loader,
        project_title=payload.project_title,
        include_rpp=include_rpp,
        include_sesx=include_sesx,
    )

    export_id = f"daw-{uuid.uuid4().hex[:12]}"
    prefix = (
        f"projects/{payload.project_id}/exports/{export_id}"
        if payload.project_id
        else f"exports/{export_id}"
    )
    zip_key = f"{prefix}/bundle.zip"
    await storage.upload_bytes(zip_key, zip_bytes, content_type="application/zip")

    rpp_key: str | None = None
    if rpp_text is not None:
        rpp_key = f"{prefix}/project.rpp"
        await storage.upload_bytes(rpp_key, rpp_text.encode("utf-8"), content_type="text/plain")

    sesx_key: str | None = None
    if sesx_text is not None:
        sesx_key = f"{prefix}/project.sesx"
        await storage.upload_bytes(sesx_key, sesx_text.encode("utf-8"), content_type="application/xml")

    return {
        "export_id": export_id,
        "zip_s3_key": zip_key,
        "zip_url": await storage.generate_presigned_url(zip_key),
        "zip_download_path": f"/api/v1/render/download/{zip_key}",
        "rpp_s3_key": rpp_key,
        "rpp_download_path": f"/api/v1/render/download/{rpp_key}" if rpp_key else None,
        "sesx_s3_key": sesx_key,
        "sesx_download_path": f"/api/v1/render/download/{sesx_key}" if sesx_key else None,
        "rpp_content": rpp_text,
        "sesx_content": sesx_text,
    }


@router.get("/download/{s3_key:path}")
async def download_export_artifact(
    s3_key: str,
    storage: StorageBackend = Depends(get_storage),
) -> Response:
    """Safely stream exported DAW bundle/session files from RustFS to the browser."""
    if ".." in s3_key or not (s3_key.startswith("exports/") or s3_key.startswith("projects/")):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid export key")
    suffix = Path(s3_key).suffix.lower()
    if suffix not in {".zip", ".rpp", ".sesx"}:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unsupported export extension")
    media_types = {
        ".zip": "application/zip",
        ".rpp": "text/plain; charset=utf-8",
        ".sesx": "application/xml; charset=utf-8",
    }
    data = await storage.download_bytes(s3_key)
    filename = Path(s3_key).name
    return Response(
        content=data,
        media_type=media_types[suffix],
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
