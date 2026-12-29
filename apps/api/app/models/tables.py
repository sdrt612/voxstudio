from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from sqlalchemy import Boolean, Column, DateTime, Float, ForeignKey, Index, Integer, String, Text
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
    cover_s3_key: str | None = Field(default=None, max_length=512)
    cover_preset: str | None = Field(default=None, max_length=64)
    radio_config_json: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
    group_id: str | None = Field(default=None, max_length=128, index=True)
    owner_id: str | None = Field(default=None, max_length=128, index=True)
    is_shared: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default="false"),
    )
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
    version: int = Field(
        default=1,
        sa_column=Column(Integer, nullable=False, server_default="1"),
    )
    workspace_revision: int = Field(
        default=1,
        sa_column=Column(Integer, nullable=False, server_default="1"),
    )
    active_plan_md: str | None = Field(
        default=None,
        sa_column=Column(Text, nullable=True),
    )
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
    owner_id: str | None = Field(default=None, max_length=128)
    group_id: str | None = Field(default=None, max_length=128)
    visibility: str = Field(default="group", max_length=32)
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
    content_tags_json: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
    embedding_model: str | None = Field(default=None, max_length=128)
    embedding_json: list[float] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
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
    user_id: str | None = Field(default=None, max_length=128)
    group_id: str | None = Field(default=None, max_length=128)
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
class UserRow(SQLModel, table=True):
    __tablename__ = "users"
    __table_args__ = (Index("ix_users_username", "username", unique=True),)

    user_id: str = Field(primary_key=True, max_length=128)
    username: str = Field(max_length=64)
    display_name: str = Field(max_length=128)
    role: str = Field(default="writer", max_length=32, index=True)
    password_hash: str = Field(sa_column=Column(Text, nullable=False))
    is_active: bool = Field(
        default=True,
        sa_column=Column(Boolean, nullable=False, server_default="true"),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class AuditLogRow(SQLModel, table=True):
    __tablename__ = "audit_logs"
    __table_args__ = (Index("ix_audit_logs_resource", "resource_type", "resource_id"),)

    id: int | None = Field(
        default=None,
        sa_column=Column(Integer, primary_key=True, autoincrement=True),
    )
    user_id: str = Field(max_length=128)
    username: str = Field(max_length=64)
    role: str = Field(max_length=32)
    action: str = Field(max_length=64, index=True)
    resource_type: str = Field(max_length=64)
    resource_id: str = Field(max_length=128)
    detail_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class AsyncJobRow(SQLModel, table=True):
    __tablename__ = "async_jobs"
    __table_args__ = (
        Index("ix_async_jobs_episode_id", "episode_id"),
        Index("ix_async_jobs_status", "status"),
    )

    job_id: str = Field(primary_key=True, max_length=128)
    job_type: str = Field(max_length=32, index=True)
    celery_task_id: str | None = Field(default=None, max_length=128)
    project_id: str | None = Field(default=None, max_length=128)
    episode_id: str | None = Field(default=None, max_length=128)
    status: str = Field(default="queued", max_length=32)
    progress_pct: int = Field(default=0, ge=0, le=100)
    message: str = Field(default="", max_length=512)
    result_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    error_message: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    created_by: str | None = Field(default=None, max_length=128)
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class SystemPromptRow(SQLModel, table=True):
    __tablename__ = "system_prompts"

    prompt_key: str = Field(primary_key=True, max_length=128)
    title: str = Field(max_length=255)
    category: str = Field(max_length=64, index=True)
    description: str = Field(default="", sa_column=Column(Text, nullable=False, server_default=""))
    content: str = Field(sa_column=Column(Text, nullable=False))
    variables_json: list[str] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class CreationSkillRow(SQLModel, table=True):
    __tablename__ = "creation_skills"
    __table_args__ = (Index("ix_creation_skills_slug", "slug"),)

    skill_id: str = Field(primary_key=True, max_length=128)
    name: str = Field(max_length=255)
    slug: str = Field(max_length=128)
    category: str = Field(default="seed_audio", max_length=64, index=True)
    program_formats_json: list[str] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    description: str = Field(default="", sa_column=Column(Text, nullable=False, server_default=""))
    content_md: str = Field(sa_column=Column(Text, nullable=False))
    tags_json: list[str] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    is_builtin: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default="false"),
    )
    scope_type: str = Field(default="system", max_length=32, index=True)
    scope_id: str | None = Field(default=None, max_length=128, index=True)
    created_by: str | None = Field(default=None, max_length=128)
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class QuickPromptTemplateRow(SQLModel, table=True):
    __tablename__ = "quick_prompt_templates"

    template_id: str = Field(primary_key=True, max_length=128)
    name: str = Field(max_length=255)
    category: str = Field(default="seed_audio", max_length=64, index=True)
    description: str = Field(default="", sa_column=Column(Text, nullable=False, server_default=""))
    template_text: str = Field(sa_column=Column(Text, nullable=False))
    variables_json: list[str] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    is_builtin: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default="false"),
    )
    scope_type: str = Field(default="system", max_length=32, index=True)
    scope_id: str | None = Field(default=None, max_length=128, index=True)
    created_by: str | None = Field(default=None, max_length=128)
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


# ---------------------------------------------------------------------------
# Private-Cloud Auth, Groups, Project Members, Invites, Scoped Prompts & Prefs
# ---------------------------------------------------------------------------


class UserGroupRow(SQLModel, table=True):
    __tablename__ = "user_groups"

    group_id: str = Field(primary_key=True, max_length=128)
    name: str = Field(max_length=128)
    description: str = Field(default="", sa_column=Column(Text, nullable=False, server_default=""))
    monthly_ai_quota_usd: float | None = Field(
        default=None,
        sa_column=Column(Float, nullable=True),
    )
    monthly_tts_chars_limit: int | None = Field(
        default=None,
        sa_column=Column(Integer, nullable=True),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class GroupMemberRow(SQLModel, table=True):
    __tablename__ = "group_members"
    __table_args__ = (
        Index("ix_group_members_group_user", "group_id", "user_id", unique=True),
        Index("ix_group_members_user_id", "user_id"),
    )

    id: int | None = Field(
        default=None,
        sa_column=Column(Integer, primary_key=True, autoincrement=True),
    )
    group_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("user_groups.group_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    user_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("users.user_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    group_role: str = Field(default="member", max_length=32)
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class ProjectMemberRow(SQLModel, table=True):
    __tablename__ = "project_members"
    __table_args__ = (
        Index("ix_project_members_project_user", "project_id", "user_id", unique=True),
        Index("ix_project_members_user_id", "user_id"),
    )

    id: int | None = Field(
        default=None,
        sa_column=Column(Integer, primary_key=True, autoincrement=True),
    )
    project_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("projects.project_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    user_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("users.user_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    project_role: str = Field(default="editor", max_length=32)
    added_by: str | None = Field(default=None, max_length=128)
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class InviteTokenRow(SQLModel, table=True):
    __tablename__ = "invite_tokens"

    token: str = Field(primary_key=True, max_length=128)
    group_id: str | None = Field(default=None, max_length=128)
    system_role: str = Field(default="member", max_length=32)
    project_id: str | None = Field(default=None, max_length=128)
    project_role: str | None = Field(default=None, max_length=32)
    created_by: str = Field(max_length=128)
    expires_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    used_by: str | None = Field(default=None, max_length=128)
    used_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class SystemPromptOverrideRow(SQLModel, table=True):
    __tablename__ = "system_prompt_overrides"
    __table_args__ = (
        Index(
            "ix_sys_prompt_override_scope_key",
            "scope_type",
            "scope_id",
            "prompt_key",
            unique=True,
        ),
    )

    override_id: str = Field(primary_key=True, max_length=128)
    scope_type: str = Field(max_length=32, index=True)  # group | project | user
    scope_id: str = Field(max_length=128, index=True)
    prompt_key: str = Field(max_length=128, index=True)
    content: str = Field(sa_column=Column(Text, nullable=False))
    created_by: str | None = Field(default=None, max_length=128)
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class UserPreferenceRow(SQLModel, table=True):
    __tablename__ = "user_preferences"

    user_id: str = Field(primary_key=True, max_length=128)
    keybindings_preset: str = Field(default="default", max_length=32)
    keybindings_json: dict[str, str] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    editor_prefs_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


# ---------------------------------------------------------------------------
# v3.0 Lightweight Python Agent Harness (Sessions, Tree Messages, Approvals)
# ---------------------------------------------------------------------------


class AgentSessionRow(SQLModel, table=True):
    __tablename__ = "agent_sessions"
    __table_args__ = (
        Index("ix_agent_sessions_project_episode", "project_id", "episode_id"),
        Index("ix_agent_sessions_user_id", "user_id"),
    )

    session_id: str = Field(primary_key=True, max_length=128)
    project_id: str | None = Field(default=None, max_length=128)
    episode_id: str | None = Field(default=None, max_length=128)
    user_id: str = Field(max_length=128)
    title: str = Field(default="AI 副导演会话", max_length=255)
    mode: str = Field(default="plan", max_length=32)  # plan | execute
    active_leaf_message_id: str | None = Field(default=None, max_length=128)
    summary_text: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    status: str = Field(default="idle", max_length=32)  # idle | running | awaiting_approval
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    updated_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class AgentMessageRow(SQLModel, table=True):
    __tablename__ = "agent_messages"
    __table_args__ = (
        Index("ix_agent_messages_session_id", "session_id"),
        Index("ix_agent_messages_parent_id", "parent_id"),
    )

    message_id: str = Field(primary_key=True, max_length=128)
    session_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("agent_sessions.session_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    parent_id: str | None = Field(default=None, max_length=128)
    role: str = Field(max_length=32)  # user | assistant | tool | system
    content: str = Field(default="", sa_column=Column(Text, nullable=False, server_default=""))
    selected_node_ids_json: list[str] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    tool_calls_json: list[dict[str, Any]] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    tool_result_json: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
    undo_snapshot_id: str | None = Field(default=None, max_length=128)
    changed_node_ids_json: list[str] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    model_plugin_id: str | None = Field(default=None, max_length=128)
    token_estimate: int = Field(default=0, ge=0)
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class AgentApprovalRow(SQLModel, table=True):
    __tablename__ = "agent_approvals"
    __table_args__ = (
        Index("ix_agent_approvals_session_id", "session_id"),
        Index("ix_agent_approvals_status", "status"),
    )

    approval_id: str = Field(primary_key=True, max_length=128)
    session_id: str = Field(
        sa_column=Column(
            String(128),
            ForeignKey("agent_sessions.session_id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    message_id: str | None = Field(default=None, max_length=128)
    tool_name: str = Field(max_length=128)
    title: str = Field(max_length=255)
    summary: str = Field(default="", sa_column=Column(Text, nullable=False, server_default=""))
    arguments_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    estimated_cost_json: dict[str, Any] = Field(
        default_factory=dict,
        sa_column=Column(JSONBType, nullable=False),
    )
    status: str = Field(default="pending", max_length=32)
    requested_by: str = Field(max_length=128)
    decided_by: str | None = Field(default=None, max_length=128)
    decision_note: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    result_json: dict[str, Any] | None = Field(
        default=None,
        sa_column=Column(JSONBType, nullable=True),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    decided_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )


# ---------------------------------------------------------------------------
# v5.0 Per-User Audio Sandbox Pool & Audio QA Reports
# ---------------------------------------------------------------------------


class SandboxInstanceRow(SQLModel, table=True):
    __tablename__ = "sandbox_instances"
    __table_args__ = (
        Index("ix_sandbox_instances_user_id", "user_id", unique=True),
        Index("ix_sandbox_instances_status", "status"),
    )

    sandbox_id: str = Field(primary_key=True, max_length=128)
    user_id: str = Field(max_length=128)
    container_id: str | None = Field(default=None, max_length=256)
    status: str = Field(default="stopped", max_length=32)  # starting|running|idle|stopped
    active_episode_id: str | None = Field(default=None, max_length=128)
    cpu_limit: float = Field(default=2.0, sa_column=Column(Float, nullable=False, server_default="2.0"))
    memory_limit_mb: int = Field(default=2048, sa_column=Column(Integer, nullable=False, server_default="2048"))
    disk_used_mb: float = Field(default=0.0, sa_column=Column(Float, nullable=False, server_default="0.0"))
    last_active_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )


class AudioQAReportRow(SQLModel, table=True):
    __tablename__ = "audio_qa_reports"
    __table_args__ = (
        Index("ix_audio_qa_reports_episode_id", "episode_id"),
        Index("ix_audio_qa_reports_asset_id", "asset_id"),
    )

    report_id: str = Field(primary_key=True, max_length=128)
    episode_id: str | None = Field(
        default=None,
        sa_column=Column(
            String(128),
            ForeignKey("episodes.episode_id", ondelete="CASCADE"),
            nullable=True,
        ),
    )
    asset_id: str | None = Field(default=None, max_length=128)
    node_id: str | None = Field(default=None, max_length=128)
    passed: bool = Field(
        default=True,
        sa_column=Column(Boolean, nullable=False, server_default="true"),
    )
    lufs: float | None = Field(default=None, sa_column=Column(Float, nullable=True))
    true_peak_dbtp: float | None = Field(default=None, sa_column=Column(Float, nullable=True))
    duration_sec: float | None = Field(default=None, sa_column=Column(Float, nullable=True))
    asr_text: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    cer_ratio: float | None = Field(default=None, sa_column=Column(Float, nullable=True))
    issues_json: list[dict[str, Any]] = Field(
        default_factory=list,
        sa_column=Column(JSONBType, nullable=False),
    )
    auto_fix_attempts: int = Field(
        default=0,
        sa_column=Column(Integer, nullable=False, server_default="0"),
    )
    created_at: datetime = Field(
        default_factory=_utc_now,
        sa_column=Column(DateTime(timezone=True), nullable=False),
    )
