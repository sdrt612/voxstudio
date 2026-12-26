from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import Column, DateTime, ForeignKey, Index, Integer, String, Text
from sqlmodel import Field, SQLModel

from ..core.database import JSONBType


def _utc_now() -> datetime:
    return datetime.now(UTC)


class ProjectRow(SQLModel, table=True):
    __tablename__ = "projects"

    project_id: str = Field(primary_key=True, max_length=128)
    title: str = Field(max_length=255)
    mode: str = Field(max_length=32, index=True)
    description: str = Field(default="", sa_column=Column(Text, nullable=False, server_default=""))
    members_json: list[dict[str, Any]] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class EpisodeRow(SQLModel, table=True):
    __tablename__ = "episodes"
    __table_args__ = (Index("ix_episodes_project_id", "project_id"),)

    episode_id: str = Field(primary_key=True, max_length=128)
    project_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("projects.project_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    title: str = Field(max_length=255)
    episode_number: int = Field(default=1, ge=1)
    review_stage: str = Field(default="draft", max_length=32)
    script_ir_json: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
    canvas_graph_json: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
    timeline_json: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class EpisodeSnapshotRow(SQLModel, table=True):
    __tablename__ = "episode_snapshots"
    __table_args__ = (Index("ix_episode_snapshots_episode_id", "episode_id"),)

    snapshot_id: str = Field(primary_key=True, max_length=128)
    episode_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("episodes.episode_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    version_number: int = Field(ge=1)
    label: str = Field(max_length=255)
    created_by: str = Field(max_length=128)
    payload_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class CharacterBibleRow(SQLModel, table=True):
    __tablename__ = "character_bibles"
    __table_args__ = (Index("ix_character_bibles_project_id", "project_id"),)

    character_id: str = Field(primary_key=True, max_length=128)
    project_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("projects.project_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    name: str = Field(max_length=128)
    aliases_json: list[str] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    voice_asset_id: str | None = Field(default=None, max_length=128)
    preferred_tts_plugin_id: str | None = Field(default=None, max_length=128)
    default_params_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class MediaAssetRow(SQLModel, table=True):
    __tablename__ = "media_assets"
    __table_args__ = (Index("ix_media_assets_project_id", "project_id"),)

    media_asset_id: str = Field(primary_key=True, max_length=128)
    project_id: str | None = Field(
        default=None,
        sa_column=Column(
            String(128),
            ForeignKey("projects.project_id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    name: str = Field(max_length=255)
    kind: str = Field(max_length=32, index=True)
    master_s3_key: str = Field(max_length=512)
    preview_s3_key: str | None = Field(default=None, max_length=512)
    peaks_s3_key: str | None = Field(default=None, max_length=512)
    duration_ms: int = Field(default=0, ge=0)
    sample_rate: int = Field(default=48000, gt=0)
    bit_depth: int = Field(default=24, ge=8, le=32)
    channels: int = Field(default=1, ge=1, le=8)
    lufs: float | None = Field(default=None)
    true_peak_dbtp: float | None = Field(default=None)
    voice_rights_json: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
    copyright_json: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
    embedding_model: str | None = Field(default=None, max_length=128)
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class PluginConfigRow(SQLModel, table=True):
    __tablename__ = "plugin_configs"
    __table_args__ = (Index("ix_plugin_configs_capability", "capability"),)

    plugin_id: str = Field(primary_key=True, max_length=128)
    name: str = Field(max_length=255)
    capability: str = Field(max_length=32)
    provider_type: str = Field(default="http", max_length=32)
    endpoint_url: str | None = Field(default=None, max_length=512)
    api_key: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    auth_header: str = Field(default="Authorization", max_length=64)
    max_concurrency: int = Field(default=4, ge=1, le=256)
    routing_weight: int = Field(default=100, ge=1, le=1000)
    timeout_s: float = Field(default=60.0, gt=0.0)
    enabled: bool = Field(default=True)
    extra_config_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class EffectPresetRow(SQLModel, table=True):
    __tablename__ = "effect_presets"

    preset_id: str = Field(primary_key=True, max_length=128)
    name: str = Field(max_length=255)
    category: str = Field(default="scene", max_length=64)
    tier: str = Field(default="builtin_dsp", max_length=32)
    is_public: bool = Field(default=True)
    chain_json: list[dict[str, Any]] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    created_by: str | None = Field(default=None, max_length=128)
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class ReviewAnnotationRow(SQLModel, table=True):
    __tablename__ = "review_annotations"
    __table_args__ = (Index("ix_review_annotations_episode_id", "episode_id"),)

    annotation_id: str = Field(primary_key=True, max_length=128)
    episode_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("episodes.episode_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    reviewer_id: str = Field(max_length=128)
    reviewer_name: str | None = Field(default=None, max_length=128)
    stage: str = Field(max_length=32)
    timestamp_ms: int = Field(default=0, ge=0)
    linked_line_id: str | None = Field(default=None, max_length=128)
    linked_clip_id: str | None = Field(default=None, max_length=128)
    comment: str = Field(sa_column=Column(Text, nullable=False))
    status: str = Field(default="open", max_length=32)
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    resolved_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )


class PluginUsageLogRow(SQLModel, table=True):
    __tablename__ = "plugin_usage_logs"
    __table_args__ = (Index("ix_plugin_usage_logs_plugin_id", "plugin_id"),)

    id: int | None = Field(
        default=None,
        sa_column=Column(Integer, primary_key=True, autoincrement=True),
    )
    plugin_id: str = Field(max_length=128)
    capability: str = Field(max_length=32)
    project_id: str | None = Field(default=None, max_length=128)
    status: str = Field(default="succeeded", max_length=32)
    latency_ms: int = Field(default=0, ge=0)
    audio_duration_ms: int = Field(default=0, ge=0)
    estimated_cost_usd: float = Field(default=0.0, ge=0.0)
    error_message: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class PluginJobRow(SQLModel, table=True):
    __tablename__ = "plugin_jobs"
    __table_args__ = (
        Index("ix_plugin_jobs_plugin_id", "plugin_id"),
        Index("ix_plugin_jobs_status", "status"),
    )

    job_id: str = Field(primary_key=True, max_length=128)
    plugin_id: str = Field(max_length=128)
    capability: str = Field(max_length=32)
    project_id: str | None = Field(default=None, max_length=128)
    episode_id: str | None = Field(default=None, max_length=128)
    external_job_id: str | None = Field(default=None, max_length=256)
    poll_url: str | None = Field(default=None, max_length=512)
    status: str = Field(default="pending", max_length=32)
    media_asset_id: str | None = Field(default=None, max_length=128)
    result_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    error_message: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class RenderJobRow(SQLModel, table=True):
    __tablename__ = "render_jobs"
    __table_args__ = (Index("ix_render_jobs_episode_id", "episode_id"),)

    render_id: str = Field(primary_key=True, max_length=128)
    episode_id: str = Field(max_length=128)
    project_id: str | None = Field(default=None, max_length=128)
    loudness_preset: str = Field(max_length=32)
    status: str = Field(default="pending", max_length=32)
    output_media_asset_id: str | None = Field(default=None, max_length=128)
    report_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    error_message: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
