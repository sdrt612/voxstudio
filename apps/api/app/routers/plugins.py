from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

import httpx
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
from vox_plugin_sdk import SILICONFLOW_ASR_DEFAULT_MODEL

from ..core.database import yield_session
from ..core.security import (
    PROJECT_EDIT_ROLES,
    AuthenticatedUser,
    get_optional_user,
    record_audit_log,
    require_creator_role,
    require_project_access,
    require_roles,
)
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
webhook_router = APIRouter(prefix="/api/v1/plugins", tags=["plugins"])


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
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[PluginConfig]:
    return await registry.list_plugins(session, capability=capability, enabled=enabled)


@router.post("", response_model=PluginConfig, status_code=status.HTTP_201_CREATED)
async def create_plugin(
    payload: PluginConfigCreate,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_roles("admin", "producer")),
) -> PluginConfig:
    try:
        dto = await registry.create_plugin(session, payload)
        record_audit_log(
            session,
            user=user,
            action="plugin.create",
            resource_type="plugin",
            resource_id=dto.plugin_id,
            detail={"capability": dto.capability.value, "provider_type": dto.provider_type.value},
        )
        await session.commit()
        return dto
    except PluginConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


@router.get("/{plugin_id}", response_model=PluginConfig)
async def get_plugin(
    plugin_id: str,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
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
    user: AuthenticatedUser | None = Depends(require_roles("admin", "producer")),
) -> PluginConfig:
    try:
        dto = await registry.update_plugin(session, plugin_id, payload)
        record_audit_log(
            session,
            user=user,
            action="plugin.update",
            resource_type="plugin",
            resource_id=plugin_id,
            detail={"fields": list(payload.model_dump(exclude_unset=True).keys())},
        )
        await session.commit()
        return dto
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc


@router.delete("/{plugin_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_plugin(
    plugin_id: str,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_roles("admin", "producer")),
) -> Response:
    try:
        await registry.delete_plugin(session, plugin_id)
        record_audit_log(
            session,
            user=user,
            action="plugin.delete",
            resource_type="plugin",
            resource_id=plugin_id,
        )
        await session.commit()
    except PluginNotFoundError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{plugin_id}/health")
async def check_plugin_health(
    plugin_id: str,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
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
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    if project_id:
        await require_project_access(session, project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    try:
        selected_id, result = await registry.invoke(
            session=session,
            capability=capability,
            payload=body,
            plugin_id=plugin_id,
            project_id=project_id,
            user_id=user.user_id if user else None,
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
    except (RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc


class MiniMaxQuickConfigRequest(BaseModel):
    api_key: str
    enable: bool = True


@router.post("/presets/minimax/api-key")
async def configure_minimax_api_key(
    payload: MiniMaxQuickConfigRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_roles("admin", "producer")),
) -> dict[str, Any]:
    cleaned_key = payload.api_key.strip()
    if not cleaned_key:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="API Key 不能为空")

    await registry.seed_builtin_presets(session)
    updated: list[PluginConfig] = []
    for pid in ("minimax-llm", "minimax-tts"):
        dto = await registry.update_plugin(
            session,
            pid,
            PluginConfigUpdate(api_key=cleaned_key, enabled=payload.enable),
        )
        updated.append(dto)

    record_audit_log(
        session,
        user=user,
        action="plugin.preset.minimax_key",
        resource_type="plugin",
        resource_id="minimax-llm,minimax-tts",
        detail={"enabled": payload.enable, "key_configured": True},
    )
    await session.commit()
    return {"configured": True, "enabled": payload.enable, "plugins": updated}


class JimengConfigureRequest(BaseModel):
    endpoint_url: str = "http://host.docker.internal:9105"
    api_key: str | None = None
    enable: bool = True
    max_credits_tts: int = 50
    max_credits_music: int = 100
    default_scenario: str = "omni-dubbing"


@router.post("/presets/jimeng/configure")
async def configure_jimeng_preset(
    payload: JimengConfigureRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_roles("admin", "producer")),
) -> dict[str, Any]:
    cleaned_url = payload.endpoint_url.strip().rstrip("/")
    if not cleaned_url:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Bridge Endpoint URL 不能为空")

    await registry.seed_builtin_presets(session)
    updated: list[PluginConfig] = []
    for pid in ("jimeng-seed-audio", "jimeng-seed-music"):
        cur = await registry.get_plugin(session, pid)
        extra = dict(cur.extra_config or {})
        extra["max_credits_tts"] = max(1, int(payload.max_credits_tts))
        extra["max_credits_music"] = max(1, int(payload.max_credits_music))
        if pid == "jimeng-seed-audio":
            extra["default_scenario"] = (
                "text-reading" if payload.default_scenario == "text-reading" else "omni-dubbing"
            )
        patch = PluginConfigUpdate(
            endpoint_url=cleaned_url,
            enabled=payload.enable,
            extra_config=extra,
        )
        if payload.api_key is not None and payload.api_key.strip():
            patch.api_key = payload.api_key.strip()
        dto = await registry.update_plugin(session, pid, patch)
        updated.append(dto)

    record_audit_log(
        session,
        user=user,
        action="plugin.preset.jimeng_configure",
        resource_type="plugin",
        resource_id="jimeng-seed-audio,jimeng-seed-music",
        detail={"endpoint_url": cleaned_url, "enabled": payload.enable},
    )
    await session.commit()

    health_info: dict[str, Any] = {"status": "unreachable"}
    try:
        health_info = await registry.check_plugin_health(session, "jimeng-seed-audio")
    except Exception as exc:
        health_info = {"status": "unreachable", "error": str(exc)}

    return {
        "configured": True,
        "enabled": payload.enable,
        "endpoint_url": cleaned_url,
        "health": health_info,
        "plugins": updated,
    }


class SiliconFlowQuickConfigRequest(BaseModel):
    api_key: str
    model: str = SILICONFLOW_ASR_DEFAULT_MODEL
    enable: bool = True


@router.post("/presets/siliconflow/api-key")
async def configure_siliconflow_api_key(
    payload: SiliconFlowQuickConfigRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_roles("admin", "producer")),
) -> dict[str, Any]:
    cleaned_key = payload.api_key.strip()
    if not cleaned_key:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="API Key 不能为空")
    cleaned_model = payload.model.strip() or SILICONFLOW_ASR_DEFAULT_MODEL

    await registry.seed_builtin_presets(session)
    cur = await registry.get_plugin(session, "siliconflow-asr-qa")
    extra = dict(cur.extra_config or {})
    extra["model"] = cleaned_model
    dto = await registry.update_plugin(
        session,
        "siliconflow-asr-qa",
        PluginConfigUpdate(
            api_key=cleaned_key,
            enabled=payload.enable,
            extra_config=extra,
        ),
    )

    record_audit_log(
        session,
        user=user,
        action="plugin.preset.siliconflow_key",
        resource_type="plugin",
        resource_id="siliconflow-asr-qa",
        detail={"enabled": payload.enable, "model": cleaned_model, "key_configured": True},
    )
    await session.commit()

    health_info: dict[str, Any]
    try:
        health_info = await registry.check_plugin_health(session, "siliconflow-asr-qa")
    except Exception as exc:
        health_info = {"status": "error", "error": str(exc)}

    return {
        "configured": True,
        "enabled": payload.enable,
        "model": cleaned_model,
        "health": health_info,
        "plugin": dto,
    }


class AudioProcessQuickConfigRequest(BaseModel):
    endpoint_url: str = "http://host.docker.internal:9106"
    api_key: str | None = None
    enable: bool = True


@router.post("/presets/audio-process/configure")
async def configure_audio_process_preset(
    payload: AudioProcessQuickConfigRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_roles("admin", "producer")),
) -> dict[str, Any]:
    cleaned_url = payload.endpoint_url.strip().rstrip("/")
    if not cleaned_url:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Endpoint URL 不能为空")

    await registry.seed_builtin_presets(session)
    patch = PluginConfigUpdate(endpoint_url=cleaned_url, enabled=payload.enable)
    if payload.api_key is not None and payload.api_key.strip():
        patch.api_key = payload.api_key.strip()
    dto = await registry.update_plugin(session, "cpu-audio-process", patch)

    record_audit_log(
        session,
        user=user,
        action="plugin.preset.audio_process_configure",
        resource_type="plugin",
        resource_id="cpu-audio-process",
        detail={"endpoint_url": cleaned_url, "enabled": payload.enable},
    )
    await session.commit()

    health_info: dict[str, Any]
    try:
        health_info = await registry.check_plugin_health(session, "cpu-audio-process")
    except Exception as exc:
        health_info = {"status": "unreachable", "error": str(exc)}

    return {
        "configured": True,
        "enabled": payload.enable,
        "endpoint_url": cleaned_url,
        "health": health_info,
        "plugin": dto,
    }


@router.get("/presets/jimeng/catalog")
async def get_jimeng_catalog(
    refresh: bool = Query(default=False),
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    await registry.seed_builtin_presets(session)
    try:
        cfg = await registry.get_plugin(session, "jimeng-seed-audio")
    except PluginNotFoundError:
        return {"configured": False, "enabled": False, "endpoint_url": None, "health": None, "catalog": None}

    endpoint = (cfg.endpoint_url or "").strip().rstrip("/")
    if not endpoint:
        return {"configured": False, "enabled": cfg.enabled, "endpoint_url": None, "health": None, "catalog": None}

    try:
        registry._validate_endpoint(endpoint)
    except ValueError as exc:
        return {
            "configured": False,
            "enabled": cfg.enabled,
            "endpoint_url": endpoint,
            "health": {"status": "blocked", "error": str(exc)},
            "catalog": None,
        }

    health_data: dict[str, Any] | None = None
    catalog_data: dict[str, Any] | None = None
    try:
        async with httpx.AsyncClient(timeout=20.0) as client:
            hr = await client.get(f"{endpoint}/health")
            if hr.status_code < 400:
                health_data = hr.json()
            else:
                health_data = {"status": "error", "code": hr.status_code, "detail": hr.text[:300]}
            if cfg.enabled and health_data and health_data.get("status") == "ok":
                url = f"{endpoint}/catalog"
                if refresh:
                    url += "?refresh=true"
                cr = await client.get(url)
                if cr.status_code < 400:
                    catalog_data = cr.json()
    except Exception as exc:
        health_data = {"status": "offline", "error": str(exc)}

    return {
        "configured": True,
        "enabled": cfg.enabled,
        "endpoint_url": endpoint,
        "extra_config": cfg.extra_config,
        "health": health_data,
        "catalog": catalog_data,
    }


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
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    if payload.project_id:
        await require_project_access(session, payload.project_id, user, allowed_roles=PROJECT_EDIT_ROLES)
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
    except (RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc


@webhook_router.post("/webhooks/{plugin_id}")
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
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    job = await session.get(PluginJobRow, job_id)
    if job is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Job '{job_id}' not found")
    if job.project_id:
        await require_project_access(session, job.project_id, user)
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
