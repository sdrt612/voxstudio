from __future__ import annotations

import base64
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any, Literal

from pathlib import Path
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    AssetKind,
    EffectChainNode,
    PluginCapability,
    ReviewAnnotation,
    ScriptIR,
    TimelineJSON,
)
from vox_media_worker import ingest_audio_asset, render_timeline

from ..core.database import yield_session
from ..core.security import (
    PROJECT_EDIT_ROLES,
    PROJECT_EXPORT_MASTER_ROLES,
    AuthenticatedUser,
    get_optional_user,
    is_system_admin,
    require_creator_role,
    require_episode_access,
    require_project_access,
)
from ..models.tables import EpisodeRow, MediaAssetRow, ProjectRow, RenderJobRow, ReviewAnnotationRow
from ..plugins.pipeline import media_row_to_dto, persist_media_asset_row, pull_audio_bytes
from ..plugins.registry import PluginRegistryService
from ..services.daw_export import export_daw_bundle_zip
from ..services.delivery_package import (
    apply_clock_fit_strategy,
    build_delivery_package_zip,
    compute_clock_fit_plan,
)
from ..services.jobs import AsyncJobService
from ..services.media_tagging import build_asset_content_tags
from ..services.storage import StorageBackend

router = APIRouter(prefix="/api/v1/render", tags=["render"])


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage


def get_registry(request: Request) -> PluginRegistryService:
    return request.app.state.plugin_registry


def get_job_service(request: Request) -> AsyncJobService:
    return request.app.state.job_service


class RenderTimelineRequest(BaseModel):
    timeline: TimelineJSON
    project_id: str | None = None
    output_name: str = "rendered_master"
    isolate_dsp: bool = False
    skip_loudness_norm: bool = False
    async_mode: bool = False


class ExportDAWRequest(BaseModel):
    timeline: TimelineJSON
    project_title: str = "VoxStudio Project"
    project_id: str | None = None
    formats: list[str] = Field(default_factory=lambda: ["rpp", "sesx"])
    async_mode: bool = False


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
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    registry: PluginRegistryService = Depends(get_registry),
    job_service: AsyncJobService = Depends(get_job_service),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Any:
    if payload.project_id:
        await require_project_access(session, payload.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    asset_keys = await _collect_asset_keys(session, payload.timeline)
    if payload.async_mode:
        job_dto = await job_service.dispatch_render_job(
            session,
            timeline=payload.timeline,
            asset_keys=asset_keys,
            project_id=payload.project_id,
            output_name=payload.output_name,
            isolate_dsp=payload.isolate_dsp,
            skip_loudness_norm=payload.skip_loudness_norm,
            created_by=user.user_id if user else None,
        )
        return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content=job_dto)

    render_id = f"rnd-{uuid.uuid4().hex[:12]}"
    now = datetime.now(UTC)
    cfg = request.app.state.settings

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
            allow_private_urls=cfg.allow_private_plugin_urls,
            allowed_hosts=cfg.ssrf_allowlist(),
        )

    try:
        wav_bytes, report = await render_timeline(
            payload.timeline,
            _asset_loader,
            external_fx_resolver=_external_fx_resolver,
            isolate_dsp=payload.isolate_dsp,
            skip_loudness_norm=payload.skip_loudness_norm,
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
        media_asset.content_tags = build_asset_content_tags(
            name=payload.output_name,
            kind=AssetKind.EXPORT_MASTER,
            text=f"{payload.timeline.loudness_preset.value} {report.integrated_lufs} LUFS",
            duration_ms=media_asset.duration_ms,
            source_engine="broadcast-render",
            extra_tags=[payload.timeline.loudness_preset.value, "48kHz", "24bit"],
            reusable=False,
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
            "wav_download_path": f"/api/v1/media/{media_asset.media_asset_id}/download?format=wav",
            "opus_download_path": (
                f"/api/v1/media/{media_asset.media_asset_id}/download?format=opus"
                if media_asset.preview_s3_key
                else None
            ),
        }
    except Exception as exc:
        job.status = "failed"
        job.error_message = str(exc)
        job.updated_at = datetime.now(UTC)
        session.add(job)
        await session.commit()
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(exc)) from exc


@router.get("/episodes/{episode_id}/renders")
async def list_episode_renders(
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    """Return the 20 most recent render records for an episode with direct download paths."""
    ep = await session.get(EpisodeRow, episode_id)
    if ep is not None:
        await require_project_access(session, ep.project_id, user)
    elif user is not None and not is_system_admin(user):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Episode '{episode_id}' not found",
        )
    stmt = (
        select(RenderJobRow)
        .where(RenderJobRow.episode_id == episode_id)
        .order_by(RenderJobRow.created_at.desc())
        .limit(20)
    )
    rows = (await session.execute(stmt)).scalars().all()
    results: list[dict[str, Any]] = []
    for row in rows:
        asset_row = (
            await session.get(MediaAssetRow, row.output_media_asset_id)
            if row.output_media_asset_id
            else None
        )
        aid = asset_row.media_asset_id if asset_row is not None else None
        has_preview = bool(asset_row and asset_row.preview_s3_key)
        results.append(
            {
                "render_id": row.render_id,
                "episode_id": row.episode_id,
                "project_id": row.project_id,
                "loudness_preset": row.loudness_preset,
                "status": row.status,
                "created_at": row.created_at.isoformat(),
                "updated_at": row.updated_at.isoformat(),
                "error_message": row.error_message,
                "report": row.report_json,
                "media_asset": (
                    media_row_to_dto(asset_row).model_dump(mode="json")
                    if asset_row is not None
                    else None
                ),
                "wav_download_path": f"/api/v1/media/{aid}/download?format=wav" if aid else None,
                "opus_download_path": (
                    f"/api/v1/media/{aid}/download?format=opus" if aid and has_preview else None
                ),
                "preview_stream_path": (
                    f"/api/v1/media/{aid}/stream/preview" if aid and has_preview else None
                ),
            }
        )
    return results


@router.post("/export-daw")
async def export_daw_endpoint(
    payload: ExportDAWRequest,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    job_service: AsyncJobService = Depends(get_job_service),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> Any:
    if payload.project_id:
        await require_project_access(session, payload.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    asset_keys = await _collect_asset_keys(session, payload.timeline)
    if payload.async_mode:
        job_dto = await job_service.dispatch_export_daw_job(
            session,
            timeline=payload.timeline,
            asset_keys=asset_keys,
            project_title=payload.project_title,
            project_id=payload.project_id,
            formats=payload.formats,
            created_by=user.user_id if user else None,
        )
        return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content=job_dto)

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
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Response:
    """Safely stream exported DAW bundle/session files from RustFS to the browser."""
    if ".." in s3_key or not (s3_key.startswith("exports/") or s3_key.startswith("projects/")):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid export key")
    suffix = Path(s3_key).suffix.lower()
    if suffix not in {".zip", ".rpp", ".sesx"}:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Unsupported export extension")
    if s3_key.startswith("projects/"):
        parts = s3_key.split("/")
        if len(parts) >= 2 and parts[1]:
            await require_project_access(session, parts[1], user, allowed_roles=PROJECT_EXPORT_MASTER_ROLES)
    elif user is not None and user.role in {"viewer", "reviewer_1", "reviewer_2"}:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权下载导出工程包")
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


class ClockFitRequest(BaseModel):
    target_duration_s: float = Field(gt=0.0, le=86400.0)
    apply: bool = False
    strategy: Literal["auto", "adjust_gaps", "trim_bed_outro", "rate_stretch"] = "auto"


@router.post("/episodes/{episode_id}/delivery-package")
async def build_delivery_package_endpoint(
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    """Build one-click Broadcast & Podcast compliance delivery ZIP (-23 LUFS WAV + -16 LUFS M4A + SRT/LRC + PDF/HTML QA report)."""
    ep, _ = await require_episode_access(session, episode_id, user, allowed_roles=PROJECT_EXPORT_MASTER_ROLES)
    proj = await session.get(ProjectRow, ep.project_id)
    if not ep.timeline_json:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该剧集尚未生成多轨时间轴，请先推送入轨")

    timeline = TimelineJSON.model_validate(ep.timeline_json)
    script_ir = ScriptIR.model_validate(ep.script_ir_json) if ep.script_ir_json else None

    # Use latest succeeded rendered master WAV when available; otherwise render fresh
    rnd_stmt = (
        select(RenderJobRow)
        .where(
            RenderJobRow.episode_id == episode_id,
            RenderJobRow.status == "succeeded",
            RenderJobRow.output_media_asset_id.is_not(None),
        )
        .order_by(RenderJobRow.created_at.desc())
        .limit(1)
    )
    latest_render = (await session.execute(rnd_stmt)).scalars().first()
    master_wav: bytes | None = None
    if latest_render and latest_render.output_media_asset_id:
        master_row = await session.get(MediaAssetRow, latest_render.output_media_asset_id)
        if master_row and master_row.master_s3_key:
            try:
                master_wav = await storage.download_bytes(master_row.master_s3_key)
            except Exception:
                master_wav = None

    if master_wav is None:
        asset_keys = await _collect_asset_keys(session, timeline)

        async def _asset_loader(aid: str) -> bytes:
            return await storage.download_bytes(asset_keys[aid])

        master_wav, _ = await render_timeline(timeline, _asset_loader)

    cover_bytes: bytes | None = None
    if proj and proj.cover_s3_key:
        try:
            cover_bytes = await storage.download_bytes(proj.cover_s3_key)
        except Exception:
            cover_bytes = None

    ann_rows = (
        await session.execute(
            select(ReviewAnnotationRow)
            .where(ReviewAnnotationRow.episode_id == episode_id)
            .order_by(ReviewAnnotationRow.timestamp_ms.asc())
        )
    ).scalars().all()
    annotations = [
        ReviewAnnotation(
            annotation_id=a.annotation_id,
            episode_id=a.episode_id,
            reviewer_id=a.reviewer_id,
            reviewer_name=a.reviewer_name,
            stage=a.stage,  # type: ignore[arg-type]
            timestamp_ms=a.timestamp_ms,
            linked_line_id=a.linked_line_id,
            linked_clip_id=a.linked_clip_id,
            comment=a.comment,
            status=a.status,  # type: ignore[arg-type]
            created_at=a.created_at,
            resolved_at=a.resolved_at,
        )
        for a in ann_rows
    ]

    asset_summaries: dict[str, str] = {}
    for tr in timeline.tracks:
        for cl in tr.clips:
            aid = cl.media_asset_id
            if aid and aid not in asset_summaries:
                arow = await session.get(MediaAssetRow, aid)
                if arow is not None:
                    tags = arow.content_tags_json if isinstance(arow.content_tags_json, dict) else {}
                    summary = str(tags.get("summary") or "").strip()
                    asset_summaries[aid] = summary or str(arow.name or "").strip()

    zip_bytes, manifest = build_delivery_package_zip(
        master_wav=master_wav,
        timeline=timeline,
        script_ir=script_ir,
        project_title=proj.title if proj else "VoxStudio Project",
        episode_title=ep.title,
        review_stage=ep.review_stage,
        cover_bytes=cover_bytes,
        cover_preset=proj.cover_preset if proj else None,
        asset_summaries=asset_summaries,
        annotations=annotations,
    )

    delivery_id = f"dlv-{uuid.uuid4().hex[:10]}"
    zip_key = f"exports/{episode_id}/{delivery_id}.zip"
    await storage.upload_bytes(zip_key, zip_bytes, content_type="application/zip")
    filename = f"voxstudio_delivery_{episode_id}_{delivery_id}.zip"
    return {
        "delivery_id": delivery_id,
        "filename": filename,
        "size_bytes": len(zip_bytes),
        "manifest": manifest,
        "download_path": f"/api/v1/render/episodes/{episode_id}/delivery-package/{delivery_id}",
    }


@router.get("/episodes/{episode_id}/delivery-package/{delivery_id}")
async def download_delivery_package(
    episode_id: str,
    delivery_id: str,
    session: AsyncSession = Depends(get_db_session),
    storage: StorageBackend = Depends(get_storage),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Response:
    if ".." in episode_id or ".." in delivery_id or "/" in delivery_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid delivery id")
    await require_episode_access(session, episode_id, user, allowed_roles=PROJECT_EXPORT_MASTER_ROLES)
    zip_key = f"exports/{episode_id}/{delivery_id}.zip"
    try:
        data = await storage.download_bytes(zip_key)
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Delivery package not found") from exc
    filename = f"voxstudio_delivery_{episode_id}_{delivery_id}.zip"
    return Response(
        content=data,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.post("/episodes/{episode_id}/clock-fit")
async def clock_fit_episode_endpoint(
    episode_id: str,
    payload: ClockFitRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    """Analyze or apply non-destructive smart clock-fit adjustments to hit broadcast target duration."""
    ep, _ = await require_episode_access(session, episode_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    if not ep.timeline_json:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该剧集尚未生成多轨时间轴")

    timeline = TimelineJSON.model_validate(ep.timeline_json)
    plan = compute_clock_fit_plan(timeline, payload.target_duration_s)
    if not payload.apply:
        return {"plan": plan, "applied": False}

    new_tl, outcome = apply_clock_fit_strategy(timeline, payload.target_duration_s, payload.strategy)
    ep.timeline_json = dict(new_tl.model_dump(mode="json"))
    ep.updated_at = datetime.now(UTC)
    session.add(ep)
    await session.commit()
    return {
        "plan": plan,
        "applied": True,
        "outcome": outcome,
        "new_duration_s": outcome["new_duration_s"],
        "timeline": new_tl.model_dump(mode="json"),
    }
