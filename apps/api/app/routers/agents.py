from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from ..agents import (
    run_broadcast_qa_agent,
    run_editing_advice_agent,
    run_music_recommendation_agent,
)
from ..core.database import yield_session
from ..plugins.registry import PluginRegistryService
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


class MusicRecommendRequest(BaseModel):
    llm_plugin_id: str | None = None
    search_plugin_id: str | None = None


@router.post("/episodes/{episode_id}/editing-advice")
async def editing_advice(
    episode_id: str,
    payload: EditingAdviceRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> dict[str, Any]:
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
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
    storage: StorageBackend = Depends(get_storage),
) -> dict[str, Any]:
    try:
        return await run_broadcast_qa_agent(
            session,
            registry,
            storage,
            episode_id,
            asr_plugin_id=payload.asr_plugin_id,
            measure_loudness=payload.measure_loudness,
            force_recheck_asr=payload.force_recheck_asr,
        )
    except KeyError as exc:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(exc)) from exc


@router.post("/episodes/{episode_id}/recommend-music")
async def recommend_music(
    episode_id: str,
    payload: MusicRecommendRequest,
    session: AsyncSession = Depends(get_db_session),
    registry: PluginRegistryService = Depends(get_registry),
) -> dict[str, Any]:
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
