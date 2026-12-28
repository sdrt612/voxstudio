from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.database import yield_session
from ..core.security import (
    AuthenticatedUser,
    get_optional_user,
    get_user_group_ids,
    is_system_admin,
    require_project_access,
)
from ..models.tables import AsyncJobRow, ProjectMemberRow, ProjectRow
from ..services.jobs import AsyncJobService, job_row_to_dto

router = APIRouter(prefix="/api/v1/jobs", tags=["jobs"])


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def get_job_service(request: Request) -> AsyncJobService:
    return request.app.state.job_service


async def _accessible_project_ids(session: AsyncSession, user: AuthenticatedUser) -> set[str]:
    gids = set(await get_user_group_ids(session, user.user_id))
    pm_pids = set(
        (
            await session.execute(
                select(ProjectMemberRow.project_id).where(ProjectMemberRow.user_id == user.user_id)
            )
        ).scalars().all()
    )
    proj_rows = (await session.execute(select(ProjectRow))).scalars().all()
    out = set(pm_pids)
    for r in proj_rows:
        if r.is_shared or r.owner_id == user.user_id or (r.group_id and r.group_id in gids):
            out.add(r.project_id)
    return out


async def _check_job_access(
    session: AsyncSession,
    row: AsyncJobRow,
    user: AuthenticatedUser | None,
) -> None:
    if user is None or is_system_admin(user):
        return
    if row.project_id:
        await require_project_access(session, row.project_id, user)
        return
    if row.created_by and row.created_by != user.user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have access to this job",
        )


@router.get("")
async def list_jobs(
    project_id: str | None = Query(default=None),
    episode_id: str | None = Query(default=None),
    status_filter: str | None = Query(default=None, alias="status"),
    limit: int = Query(default=30, ge=1, le=200),
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    if project_id:
        await require_project_access(session, project_id, user)
    stmt = select(AsyncJobRow)
    if project_id:
        stmt = stmt.where(AsyncJobRow.project_id == project_id)
    if episode_id:
        stmt = stmt.where(AsyncJobRow.episode_id == episode_id)
    if status_filter:
        stmt = stmt.where(AsyncJobRow.status == status_filter)
    stmt = stmt.order_by(AsyncJobRow.created_at.desc()).limit(limit)
    rows = list((await session.execute(stmt)).scalars().all())
    if user is not None and not is_system_admin(user) and not project_id:
        allowed_pids = await _accessible_project_ids(session, user)
        rows = [
            r
            for r in rows
            if (r.created_by and r.created_by == user.user_id)
            or (r.project_id and r.project_id in allowed_pids)
        ]
    return [job_row_to_dto(r) for r in rows]


@router.get("/{job_id}")
async def get_job(
    job_id: str,
    session: AsyncSession = Depends(get_db_session),
    job_service: AsyncJobService = Depends(get_job_service),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    row = await session.get(AsyncJobRow, job_id)
    if row is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Job '{job_id}' not found")
    await _check_job_access(session, row, user)
    row = await job_service.sync_celery_job(session, row)
    return job_row_to_dto(row)


@router.get("/{job_id}/events")
async def stream_job_events(
    job_id: str,
    request: Request,
    job_service: AsyncJobService = Depends(get_job_service),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> StreamingResponse:
    """Server-Sent Events (SSE) stream reporting async job progress until completion."""
    async with request.app.state.session_factory() as session:
        init_row = await session.get(AsyncJobRow, job_id)
        if init_row is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Job '{job_id}' not found")
        await _check_job_access(session, init_row, user)

    async def _gen() -> AsyncIterator[str]:
        for _ in range(300):
            if await request.is_disconnected():
                break
            async with request.app.state.session_factory() as session:
                row = await session.get(AsyncJobRow, job_id)
                if row is None:
                    yield f"event: error\ndata: {json.dumps({'detail': 'Job not found'})}\n\n"
                    return
                row = await job_service.sync_celery_job(session, row)
                dto = job_row_to_dto(row)
                yield f"data: {json.dumps(dto, ensure_ascii=False)}\n\n"
                if row.status in {"succeeded", "failed"}:
                    return
            await asyncio.sleep(0.4)

    return StreamingResponse(
        _gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
