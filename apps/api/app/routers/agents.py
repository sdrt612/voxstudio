from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from ..agents import (
    run_broadcast_qa_agent,
    run_editing_advice_agent,
    run_music_recommendation_agent,
)
from ..core.database import yield_session
from ..core.security import (
    PROJECT_EDIT_ROLES,
    AuthenticatedUser,
    get_optional_user,
    require_creator_role,
    require_episode_access,
)
from ..models.tables import EpisodeRow
from ..plugins.registry import PluginRegistryService
from ..services.jobs import AsyncJobService
from ..services.storage import StorageBackend

router = APIRouter(prefix="/api/v1/agents", tags=["agents"])


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_registry(request: Request) -> PluginRegistryService:
    return request.app.state.plugin_registry


def get_storage(request: Request) -> StorageBackend:
    return request.app.state.storage


class EditingAdviceRequest(BaseModel):
    llm_plugin_id: str | None = None
    apply_adjustments: bool = False


class BroadcastQARequest(BaseModel):
    asr_plugin_id: str | None = None
    measure_loudness: bool = True
    force_recheck_asr: bool = False
    check_raw_mix: bool = False
    async_mode: bool = False


class MusicRecommendRequest(BaseModel):
    llm_plugin_id: str | None = None
    search_plugin_id: str | None = None


@router.post("/episodes/{episode_id}/editing-advice")
async def editing_advice(
    episode_id: str,
    payload: EditingAdviceRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    await require_episode_access(
        session,
        episode_id,
        user,
        allowed_roles=PROJECT_EDIT_ROLES if payload.apply_adjustments else None,
    )
    try:
        return await run_editing_advice_agent(
            session,
            registry,
            episode_id,
            llm_plugin_id=payload.llm_plugin_id,
            apply_adjustments=payload.apply_adjustments,
        )
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@router.post("/episodes/{episode_id}/qa-report")
async def qa_report(
    episode_id: str,
    payload: BroadcastQARequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    storage: StorageBackend = Depends(get_storage),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Any:
    ep, _ = await require_episode_access(session, episode_id, user)
    if payload.async_mode:
        job_service: AsyncJobService = request.app.state.job_service
        job_dto = await job_service.dispatch_qa_job(
            session,
            episode_id=episode_id,
            project_id=ep.project_id,
            asr_plugin_id=payload.asr_plugin_id,
            measure_loudness=payload.measure_loudness,
            force_recheck_asr=payload.force_recheck_asr,
            check_raw_mix=payload.check_raw_mix,
            created_by=user.user_id if user else None,
        )
        return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content=job_dto)

    try:
        return await run_broadcast_qa_agent(
            session,
            registry,
            storage,
            episode_id,
            asr_plugin_id=payload.asr_plugin_id,
            measure_loudness=payload.measure_loudness,
            force_recheck_asr=payload.force_recheck_asr,
            check_raw_mix=payload.check_raw_mix,
        )
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@router.post("/episodes/{episode_id}/recommend-music")
async def recommend_music(
    episode_id: str,
    payload: MusicRecommendRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    user: AuthenticatedUser | None = Depends(require_creator_role()),
) -> dict[str, Any]:
    await require_episode_access(session, episode_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    try:
        return await run_music_recommendation_agent(
            session,
            registry,
            episode_id,
            llm_plugin_id=payload.llm_plugin_id,
            search_plugin_id=payload.search_plugin_id,
        )
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc
