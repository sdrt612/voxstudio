from __future__ import annotations

import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import ReviewAnnotation, ReviewStage, ReviewStatus, TimelineJSON

from ..core.database import yield_session
from ..core.security import (
    AuthenticatedUser,
    ensure_project_review_permission,
    get_optional_user,
    is_system_admin,
    record_audit_log,
    require_episode_access,
    require_project_access,
    resolve_project_role,
)
from ..models.tables import EpisodeRow, PluginUsageLogRow, ReviewAnnotationRow

router = APIRouter(prefix="/api/v1/review", tags=["review"])

_STAGE_ORDER = [
    ReviewStage.DRAFT,
    ReviewStage.REVIEW_1,
    ReviewStage.REVIEW_2,
    ReviewStage.REVIEW_3,
    ReviewStage.FINAL,
]


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def _row_to_dto(row: ReviewAnnotationRow) -> ReviewAnnotation:
    return ReviewAnnotation(
        annotation_id=row.annotation_id,
        episode_id=row.episode_id,
        reviewer_id=row.reviewer_id,
        reviewer_name=row.reviewer_name,
        stage=ReviewStage(row.stage),
        timestamp_ms=row.timestamp_ms,
        linked_line_id=row.linked_line_id,
        linked_clip_id=row.linked_clip_id,
        comment=row.comment,
        status=ReviewStatus(row.status),
        created_at=row.created_at,
        resolved_at=row.resolved_at,
    )


def _auto_link_from_timeline(
    timeline_json: dict[str, Any] | None, timestamp_ms: int
) -> tuple[str | None, str | None]:
    if not timeline_json:
        return None, None
    try:
        tl = TimelineJSON.model_validate(timeline_json)
    except Exception:
        return None, None
    for track in tl.tracks:
        for clip in track.clips:
            if clip.start_ms <= timestamp_ms <= clip.start_ms + clip.duration_ms:
                return clip.clip_id, clip.linked_line_id
    return None, None


class AnnotationCreateRequest(BaseModel):
    reviewer_id: str = "reviewer-1"
    reviewer_name: str | None = "审片员"
    stage: ReviewStage = ReviewStage.REVIEW_1
    timestamp_ms: int = Field(ge=0)
    linked_line_id: str | None = None
    linked_clip_id: str | None = None
    comment: str


class AnnotationUpdateRequest(BaseModel):
    comment: str | None = None
    stage: ReviewStage | None = None
    status: ReviewStatus | None = None


class AdvanceStageRequest(BaseModel):
    target_stage: ReviewStage | None = None
    require_all_resolved: bool = True


@router.get("/episodes/{episode_id}/annotations", response_model=list[ReviewAnnotation])
async def list_annotations(
    episode_id: str,
    stage: ReviewStage | None = Query(default=None),
    status_filter: ReviewStatus | None = Query(default=None, alias="status"),
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[ReviewAnnotation]:
    await require_episode_access(session, episode_id, user)
    stmt = select(ReviewAnnotationRow).where(ReviewAnnotationRow.episode_id == episode_id)
    if stage is not None:
        stmt = stmt.where(ReviewAnnotationRow.stage == stage.value)
    if status_filter is not None:
        stmt = stmt.where(ReviewAnnotationRow.status == status_filter.value)
    stmt = stmt.order_by(ReviewAnnotationRow.timestamp_ms.asc(), ReviewAnnotationRow.created_at.asc())
    rows = (await session.execute(stmt)).scalars().all()
    return [_row_to_dto(r) for r in rows]


@router.post(
    "/episodes/{episode_id}/annotations",
    response_model=ReviewAnnotation,
    status_code=status.HTTP_201_CREATED,
)
async def create_annotation(
    episode_id: str,
    payload: AnnotationCreateRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> ReviewAnnotation:
    ep, role = await require_episode_access(session, episode_id, user)
    if user is not None and not is_system_admin(user) and role == "viewer":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="旁听角色不可创建批注")
    if not payload.comment.strip():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Comment cannot be empty")

    clip_id = payload.linked_clip_id
    line_id = payload.linked_line_id
    if not clip_id or not line_id:
        auto_clip, auto_line = _auto_link_from_timeline(ep.timeline_json, payload.timestamp_ms)
        clip_id = clip_id or auto_clip
        line_id = line_id or auto_line

    row = ReviewAnnotationRow(
        annotation_id=f"ann-{uuid.uuid4().hex[:10]}",
        episode_id=episode_id,
        reviewer_id=user.user_id if user else payload.reviewer_id,
        reviewer_name=user.display_name if user else payload.reviewer_name,
        stage=payload.stage.value,
        timestamp_ms=payload.timestamp_ms,
        linked_line_id=line_id,
        linked_clip_id=clip_id,
        comment=payload.comment.strip(),
        status=ReviewStatus.OPEN.value,
        created_at=_utc_now(),
        resolved_at=None,
    )
    session.add(row)
    record_audit_log(
        session,
        user=user,
        action="review.annotation.create",
        resource_type="episode",
        resource_id=episode_id,
        detail={"annotation_id": row.annotation_id, "stage": row.stage},
    )
    await session.commit()
    await session.refresh(row)
    return _row_to_dto(row)


@router.patch(
    "/episodes/{episode_id}/annotations/{annotation_id}",
    response_model=ReviewAnnotation,
)
async def update_annotation(
    episode_id: str,
    annotation_id: str,
    payload: AnnotationUpdateRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> ReviewAnnotation:
    ep, role = await require_episode_access(session, episode_id, user)
    row = await session.get(ReviewAnnotationRow, annotation_id)
    if row is None or row.episode_id != episode_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Annotation '{annotation_id}' not found",
        )
    if (
        user is not None
        and not is_system_admin(user)
        and row.reviewer_id != user.user_id
        and role not in {"producer", "editor", "reviewer_1", "reviewer_2", "reviewer_3"}
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权修改该审片批注")
    if payload.comment is not None:
        row.comment = payload.comment.strip()
    if payload.stage is not None:
        row.stage = payload.stage.value
    if payload.status is not None:
        row.status = payload.status.value
        row.resolved_at = _utc_now() if payload.status == ReviewStatus.RESOLVED else None
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return _row_to_dto(row)


@router.delete(
    "/episodes/{episode_id}/annotations/{annotation_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_annotation(
    episode_id: str,
    annotation_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> Response:
    ep, role = await require_episode_access(session, episode_id, user)
    row = await session.get(ReviewAnnotationRow, annotation_id)
    if row is None or row.episode_id != episode_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Annotation '{annotation_id}' not found",
        )
    if user is not None and not is_system_admin(user) and row.reviewer_id != user.user_id and role != "producer":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅批注作者、制片人或管理员可删除批注")
    await session.delete(row)
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


_STAGE_LABELS_ZH = {
    "draft": "草稿",
    "review_1": "一审",
    "review_2": "二审",
    "review_3": "三审",
    "final": "定稿",
}


@router.post("/episodes/{episode_id}/advance-stage")
async def advance_review_stage(
    episode_id: str,
    payload: AdvanceStageRequest,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Episode '{episode_id}' not found")
    cur_stage = ReviewStage(ep.review_stage)
    cur_idx = _STAGE_ORDER.index(cur_stage)

    if payload.target_stage is not None:
        next_stage = payload.target_stage
    else:
        next_stage = _STAGE_ORDER[min(len(_STAGE_ORDER) - 1, cur_idx + 1)]

    await ensure_project_review_permission(session, ep.project_id, user, next_stage.value)

    next_idx = _STAGE_ORDER.index(next_stage)
    is_forward = next_idx > cur_idx

    if is_forward and payload.require_all_resolved:
        open_count_stmt = (
            select(func.count())
            .select_from(ReviewAnnotationRow)
            .where(ReviewAnnotationRow.episode_id == episode_id)
            .where(ReviewAnnotationRow.status == ReviewStatus.OPEN.value)
        )
        open_count = int((await session.execute(open_count_stmt)).scalar_one())
        if open_count > 0:
            stage_label = _STAGE_LABELS_ZH.get(next_stage.value, next_stage.value)
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"尚有 {open_count} 条未关闭的审片批注，请全部解决后再推进至「{stage_label}」",
            )

    ep.review_stage = next_stage.value
    ep.updated_at = _utc_now()
    session.add(ep)
    record_audit_log(
        session,
        user=user,
        action="review.stage.advance",
        resource_type="episode",
        resource_id=episode_id,
        detail={"from": cur_stage.value, "to": ep.review_stage},
    )
    await session.commit()
    await session.refresh(ep)
    return {
        "episode_id": episode_id,
        "previous_stage": cur_stage.value,
        "review_stage": ep.review_stage,
    }


@router.get("/metering")
async def get_plugin_metering(
    project_id: str | None = Query(default=None),
    limit: int = Query(default=25, ge=1, le=200),
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    if project_id:
        await require_project_access(session, project_id, user)
    base_where = []
    if project_id:
        base_where.append(PluginUsageLogRow.project_id == project_id)

    total_stmt = select(
        func.count(PluginUsageLogRow.id),
        func.coalesce(func.avg(PluginUsageLogRow.latency_ms), 0.0),
        func.coalesce(func.sum(PluginUsageLogRow.audio_duration_ms), 0),
        func.coalesce(func.sum(PluginUsageLogRow.estimated_cost_usd), 0.0),
    )
    if base_where:
        total_stmt = total_stmt.where(*base_where)
    total_calls, avg_latency, total_audio_ms, total_cost = (
        await session.execute(total_stmt)
    ).one()

    ok_stmt = select(func.count(PluginUsageLogRow.id)).where(
        PluginUsageLogRow.status == "succeeded", *base_where
    )
    succeeded_calls = int((await session.execute(ok_stmt)).scalar_one())
    failed_calls = max(0, int(total_calls) - succeeded_calls)

    by_stmt = select(
        PluginUsageLogRow.plugin_id,
        PluginUsageLogRow.capability,
        func.count(PluginUsageLogRow.id),
        func.coalesce(func.avg(PluginUsageLogRow.latency_ms), 0.0),
        func.coalesce(func.sum(PluginUsageLogRow.audio_duration_ms), 0),
        func.coalesce(func.sum(PluginUsageLogRow.estimated_cost_usd), 0.0),
    )
    if base_where:
        by_stmt = by_stmt.where(*base_where)
    by_stmt = by_stmt.group_by(PluginUsageLogRow.plugin_id, PluginUsageLogRow.capability).order_by(
        func.count(PluginUsageLogRow.id).desc()
    )
    by_plugin = [
        {
            "plugin_id": pid,
            "capability": cap,
            "call_count": int(cnt),
            "avg_latency_ms": round(float(lat), 1),
            "total_audio_duration_ms": int(dur),
            "estimated_cost_usd": round(float(cost), 4),
        }
        for pid, cap, cnt, lat, dur, cost in (await session.execute(by_stmt)).all()
    ]

    recent_stmt = select(PluginUsageLogRow)
    if base_where:
        recent_stmt = recent_stmt.where(*base_where)
    recent_stmt = recent_stmt.order_by(PluginUsageLogRow.created_at.desc()).limit(limit)
    recent_logs = [
        {
            "id": r.id,
            "plugin_id": r.plugin_id,
            "capability": r.capability,
            "project_id": r.project_id,
            "status": r.status,
            "latency_ms": r.latency_ms,
            "audio_duration_ms": r.audio_duration_ms,
            "estimated_cost_usd": r.estimated_cost_usd,
            "error_message": r.error_message,
            "created_at": r.created_at.isoformat(),
        }
        for r in (await session.execute(recent_stmt)).scalars().all()
    ]

    by_user_stmt = select(
        PluginUsageLogRow.user_id,
        func.count(PluginUsageLogRow.id),
        func.coalesce(func.sum(PluginUsageLogRow.audio_duration_ms), 0),
        func.coalesce(func.sum(PluginUsageLogRow.estimated_cost_usd), 0.0),
    )
    if base_where:
        by_user_stmt = by_user_stmt.where(*base_where)
    by_user_stmt = by_user_stmt.group_by(PluginUsageLogRow.user_id)
    by_user = [
        {
            "user_id": uid or "system",
            "call_count": int(cnt),
            "total_audio_duration_ms": int(dur),
            "estimated_cost_usd": round(float(cost), 4),
        }
        for uid, cnt, dur, cost in (await session.execute(by_user_stmt)).all()
    ]

    by_group_stmt = select(
        PluginUsageLogRow.group_id,
        func.count(PluginUsageLogRow.id),
        func.coalesce(func.sum(PluginUsageLogRow.audio_duration_ms), 0),
        func.coalesce(func.sum(PluginUsageLogRow.estimated_cost_usd), 0.0),
    )
    if base_where:
        by_group_stmt = by_group_stmt.where(*base_where)
    by_group_stmt = by_group_stmt.group_by(PluginUsageLogRow.group_id)
    by_group = [
        {
            "group_id": gid or "grp-default",
            "call_count": int(cnt),
            "total_audio_duration_ms": int(dur),
            "estimated_cost_usd": round(float(cost), 4),
        }
        for gid, cnt, dur, cost in (await session.execute(by_group_stmt)).all()
    ]

    return {
        "totals": {
            "total_calls": int(total_calls),
            "succeeded_calls": succeeded_calls,
            "failed_calls": failed_calls,
            "avg_latency_ms": round(float(avg_latency), 1),
            "total_audio_duration_ms": int(total_audio_ms),
            "estimated_cost_usd": round(float(total_cost), 4),
        },
        "by_plugin": by_plugin,
        "by_user": by_user,
        "by_group": by_group,
        "recent_logs": recent_logs,
    }
