from __future__ import annotations

from datetime import UTC, datetime

from pydantic import BaseModel, Field

from .common import ReviewStage, ReviewStatus


def _utc_now() -> datetime:
    return datetime.now(UTC)


class ReviewAnnotation(BaseModel):
    annotation_id: str
    episode_id: str
    reviewer_id: str
    reviewer_name: str | None = None
    stage: ReviewStage
    timestamp_ms: int = Field(ge=0)
    linked_line_id: str | None = None
    linked_clip_id: str | None = None
    comment: str
    status: ReviewStatus = ReviewStatus.OPEN
    created_at: datetime = Field(default_factory=_utc_now)
    resolved_at: datetime | None = None
