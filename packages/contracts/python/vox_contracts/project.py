from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from pydantic import BaseModel, Field

from .common import PluginCapability, ProjectMode, ProjectRole, ReviewStage


def _utc_now() -> datetime:
    return datetime.now(UTC)


class ProjectMember(BaseModel):
    user_id: str
    display_name: str
    role: ProjectRole = ProjectRole.EDITOR


class PluginUsageRecord(BaseModel):
    plugin_id: str
    capability: PluginCapability
    call_count: int = Field(default=0, ge=0)
    total_duration_ms: int = Field(default=0, ge=0)
    estimated_cost_usd: float = Field(default=0.0, ge=0.0)


class VersionSnapshot(BaseModel):
    snapshot_id: str
    episode_id: str
    version_number: int = Field(ge=1)
    label: str
    created_by: str
    created_at: datetime = Field(default_factory=_utc_now)
    payload: dict[str, Any] = Field(default_factory=dict)


class Episode(BaseModel):
    episode_id: str
    project_id: str
    title: str
    episode_number: int = Field(default=1, ge=1)
    review_stage: ReviewStage = ReviewStage.DRAFT
    script_ir: dict[str, Any] | None = None
    canvas_graph: dict[str, Any] | None = None
    timeline_json: dict[str, Any] | None = None
    snapshots: list[VersionSnapshot] = Field(default_factory=list)
    duration_ms: int = Field(default=0, ge=0)
    latest_master_asset_id: str | None = None
    has_script: bool = False
    has_canvas: bool = False
    has_timeline: bool = False
    created_at: datetime = Field(default_factory=_utc_now)
    updated_at: datetime = Field(default_factory=_utc_now)


class BroadcastPackaging(BaseModel):
    intro_jingle_asset_id: str | None = None
    outro_jingle_asset_id: str | None = None
    stinger_asset_id: str | None = None
    bed_music_asset_id: str | None = None
    bed_music_gain_db: float = Field(default=-8.0, ge=-36.0, le=12.0)
    bed_music_auto_ducking: bool = True


class Project(BaseModel):
    project_id: str
    title: str
    mode: ProjectMode
    description: str = ""
    cover_s3_key: str | None = None
    cover_preset: str | None = None
    cover_url: str | None = None
    program_format: str | None = None
    default_skill_ids: list[str] = Field(default_factory=list)
    target_duration_s: int | None = Field(default=None, ge=0)
    template_episode_id: str | None = None
    broadcast_packaging: BroadcastPackaging | None = None
    members: list[ProjectMember] = Field(default_factory=list)
    episodes: list[Episode] = Field(default_factory=list)
    plugin_usage: list[PluginUsageRecord] = Field(default_factory=list)
    episode_count: int = Field(default=0, ge=0)
    total_duration_ms: int = Field(default=0, ge=0)
    character_count: int = Field(default=0, ge=0)
    latest_stage: ReviewStage = ReviewStage.DRAFT
    created_at: datetime = Field(default_factory=_utc_now)
    updated_at: datetime = Field(default_factory=_utc_now)
