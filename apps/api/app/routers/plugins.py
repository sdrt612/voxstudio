from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    PluginCapability,
    PluginConfig,
    PluginConfigCreate,
    PluginConfigUpdate,
    TTSRequest,
)

from ..core.database import yield_session
from ..models.tables import PluginJobRow
from ..plugins.limiter import ConcurrencyLimitExceeded
from ..plugins.pipeline import PluginPipelineService
from ..plugins.registry import (
    PluginCapabilityMismatchError,
    PluginConflictError,
    PluginNotFoundError,
    PluginRegistryService,
)

router = APIRouter(prefix="/api/v1/plugins", tags=["plugins"])


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_registry(request: Request) -> PluginRegistryService:
    return request.app.state.plugin_registry


@router.get("", response_model=list[PluginConfig])
async def list_plugins(
    capability: PluginCapability | None = Query(default=None),
    enabled: bool | None = Query(default=None),
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> list[PluginConfig]:
    return await registry.list_plugins(session, capability=capability, enabled=enabled)


@router.post("", response_model=PluginConfig, status_code=status.HTTP_201_CREATED)
async def create_plugin(
    payload: PluginConfigCreate,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> PluginConfig:
    try:
        return await registry.create_plugin(session, payload)
    except PluginConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


@router.get("/{plugin_id}", response_model=PluginConfig)
async def get_plugin(
    plugin_id: str,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> PluginConfig:
    try:
        return await registry.get_plugin(session, plugin_id)
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@router.patch("/{plugin_id}", response_model=PluginConfig)
async def update_plugin(
    plugin_id: str,
    payload: PluginConfigUpdate,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> PluginConfig:
    try:
        return await registry.update_plugin(session, plugin_id, payload)
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@router.delete("/{plugin_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_plugin(
    plugin_id: str,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> Response:
    try:
        await registry.delete_plugin(session, plugin_id)
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{plugin_id}/health")
async def check_plugin_health(
    plugin_id: str,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> dict[str, Any]:
    try:
        return await registry.check_plugin_health(session, plugin_id)
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@router.post("/invoke/{capability}")
async def invoke_plugin(
    capability: PluginCapability,
    body: dict[str, Any],
    plugin_id: str | None = Query(default=None),
    project_id: str | None = Query(default=None),
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> dict[str, Any]:
    try:
        selected_id, result = await registry.invoke(
            session=session,
            capability=capability,
            payload=body,
            plugin_id=plugin_id,
            project_id=project_id,
        )
        return {
            "plugin_id": selected_id,
            "capability": capability.value,
            "result": result,
        }
    except ConcurrencyLimitExceeded as exc:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)) from exc
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (PluginCapabilityMismatchError, ValidationError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


class PipelineSynthesizeRequest(BaseModel):
    tts_request: TTSRequest
    plugin_id: str | None = None
    project_id: str | None = None
    asset_name: str = "dialogue_take"
    run_asr_qa: bool = False
    asr_plugin_id: str | None = None


def get_pipeline(request: Request) -> PluginPipelineService:
    return request.app.state.plugin_pipeline


@router.post("/pipeline/synthesize", status_code=status.HTTP_201_CREATED)
async def pipeline_synthesize(
    payload: PipelineSynthesizeRequest,
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
) -> dict[str, Any]:
    try:
        return await pipeline.synthesize_with_pipeline(
            session=session,
            tts_request=payload.tts_request,
            plugin_id=payload.plugin_id,
            project_id=payload.project_id,
            asset_name=payload.asset_name,
            run_asr_qa=payload.run_asr_qa,
            asr_plugin_id=payload.asr_plugin_id,
        )
    except ConcurrencyLimitExceeded as exc:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(exc)) from exc
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except (PluginCapabilityMismatchError, ValidationError, ValueError) as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


@router.post("/webhooks/{plugin_id}")
async def receive_plugin_webhook(
    plugin_id: str,
    request: Request,
    x_vox_signature: str | None = Header(default=None),
    session: AsyncSession = Depends(get_db_session),
    pipeline: PluginPipelineService = Depends(get_pipeline),
) -> dict[str, Any]:
    raw_body = await request.body()
    default_secret = request.app.state.settings.plugin_secret_key
    try:
        job = await pipeline.handle_webhook(
            session=session,
            plugin_id=plugin_id,
            raw_body=raw_body,
            signature=x_vox_signature,
            default_secret=default_secret,
        )
        return {
            "job_id": job.job_id,
            "plugin_id": job.plugin_id,
            "status": job.status,
            "media_asset_id": job.media_asset_id,
        }
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ValueError as exc:
        if "signature" in str(exc).lower():
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(exc)) from exc
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


@router.get("/jobs/{job_id}")
async def get_plugin_job(
    job_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    job = await session.get(PluginJobRow, job_id)
    if job is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Job '{job_id}' not found")
    return {
        "job_id": job.job_id,
        "plugin_id": job.plugin_id,
        "capability": job.capability,
        "project_id": job.project_id,
        "episode_id": job.episode_id,
        "external_job_id": job.external_job_id,
        "poll_url": job.poll_url,
        "status": job.status,
        "media_asset_id": job.media_asset_id,
        "result_json": job.result_json,
        "error_message": job.error_message,
        "created_at": job.created_at.isoformat(),
        "updated_at": job.updated_at.isoformat(),
    }
