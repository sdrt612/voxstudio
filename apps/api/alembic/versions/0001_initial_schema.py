"""Initial VoxStudio Phase 0 schema.

Revision ID: 0001_initial_schema
Revises:
Create Date: 2026-12-25 00:00:00
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0001_initial_schema"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

JSONB_VARIANT = postgresql.JSONB().with_variant(sa.JSON(), "sqlite")


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute("CREATE EXTENSION IF NOT EXISTS vector")

    op.create_table(
        "projects",
        sa.Column("project_id", sa.String(length=128), primary_key=True),
        sa.Column("title", sa.String(length=255), nullable=False),
        sa.Column("mode", sa.String(length=32), nullable=False),
        sa.Column("description", sa.Text(), nullable=False, server_default=""),
        sa.Column("members_json", JSONB_VARIANT, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_projects_mode", "projects", ["mode"])

    op.create_table(
        "episodes",
        sa.Column("episode_id", sa.String(length=128), primary_key=True),
        sa.Column(
            "project_id",
            sa.String(length=128),
            sa.ForeignKey("projects.project_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("title", sa.String(length=255), nullable=False),
        sa.Column("episode_number", sa.Integer(), nullable=False),
        sa.Column("review_stage", sa.String(length=32), nullable=False),
        sa.Column("script_ir_json", JSONB_VARIANT, nullable=True),
        sa.Column("canvas_graph_json", JSONB_VARIANT, nullable=True),
        sa.Column("timeline_json", JSONB_VARIANT, nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_episodes_project_id", "episodes", ["project_id"])

    op.create_table(
        "episode_snapshots",
        sa.Column("snapshot_id", sa.String(length=128), primary_key=True),
        sa.Column(
            "episode_id",
            sa.String(length=128),
            sa.ForeignKey("episodes.episode_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("version_number", sa.Integer(), nullable=False),
        sa.Column("label", sa.String(length=255), nullable=False),
        sa.Column("created_by", sa.String(length=128), nullable=False),
        sa.Column("payload_json", JSONB_VARIANT, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_episode_snapshots_episode_id", "episode_snapshots", ["episode_id"])

    op.create_table(
        "character_bibles",
        sa.Column("character_id", sa.String(length=128), primary_key=True),
        sa.Column(
            "project_id",
            sa.String(length=128),
            sa.ForeignKey("projects.project_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("name", sa.String(length=128), nullable=False),
        sa.Column("aliases_json", JSONB_VARIANT, nullable=False),
        sa.Column("voice_asset_id", sa.String(length=128), nullable=True),
        sa.Column("preferred_tts_plugin_id", sa.String(length=128), nullable=True),
        sa.Column("default_params_json", JSONB_VARIANT, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_character_bibles_project_id", "character_bibles", ["project_id"])

    op.create_table(
        "media_assets",
        sa.Column("media_asset_id", sa.String(length=128), primary_key=True),
        sa.Column(
            "project_id",
            sa.String(length=128),
            sa.ForeignKey("projects.project_id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("name", sa.String(length=255), nullable=False),
        sa.Column("kind", sa.String(length=32), nullable=False),
        sa.Column("master_s3_key", sa.String(length=512), nullable=False),
        sa.Column("preview_s3_key", sa.String(length=512), nullable=True),
        sa.Column("peaks_s3_key", sa.String(length=512), nullable=True),
        sa.Column("duration_ms", sa.Integer(), nullable=False),
        sa.Column("sample_rate", sa.Integer(), nullable=False),
        sa.Column("bit_depth", sa.Integer(), nullable=False),
        sa.Column("channels", sa.Integer(), nullable=False),
        sa.Column("lufs", sa.Float(), nullable=True),
        sa.Column("true_peak_dbtp", sa.Float(), nullable=True),
        sa.Column("voice_rights_json", JSONB_VARIANT, nullable=True),
        sa.Column("copyright_json", JSONB_VARIANT, nullable=True),
        sa.Column("embedding_model", sa.String(length=128), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_media_assets_project_id", "media_assets", ["project_id"])
    op.create_index("ix_media_assets_kind", "media_assets", ["kind"])

    op.create_table(
        "plugin_configs",
        sa.Column("plugin_id", sa.String(length=128), primary_key=True),
        sa.Column("name", sa.String(length=255), nullable=False),
        sa.Column("capability", sa.String(length=32), nullable=False),
        sa.Column("provider_type", sa.String(length=32), nullable=False),
        sa.Column("endpoint_url", sa.String(length=512), nullable=True),
        sa.Column("api_key", sa.Text(), nullable=True),
        sa.Column("auth_header", sa.String(length=64), nullable=False),
        sa.Column("max_concurrency", sa.Integer(), nullable=False),
        sa.Column("routing_weight", sa.Integer(), nullable=False),
        sa.Column("timeout_s", sa.Float(), nullable=False),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("extra_config_json", JSONB_VARIANT, nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_plugin_configs_capability", "plugin_configs", ["capability"])

    op.create_table(
        "effect_presets",
        sa.Column("preset_id", sa.String(length=128), primary_key=True),
        sa.Column("name", sa.String(length=255), nullable=False),
        sa.Column("category", sa.String(length=64), nullable=False),
        sa.Column("tier", sa.String(length=32), nullable=False),
        sa.Column("is_public", sa.Boolean(), nullable=False),
        sa.Column("chain_json", JSONB_VARIANT, nullable=False),
        sa.Column("created_by", sa.String(length=128), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )

    op.create_table(
        "review_annotations",
        sa.Column("annotation_id", sa.String(length=128), primary_key=True),
        sa.Column(
            "episode_id",
            sa.String(length=128),
            sa.ForeignKey("episodes.episode_id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("reviewer_id", sa.String(length=128), nullable=False),
        sa.Column("reviewer_name", sa.String(length=128), nullable=True),
        sa.Column("stage", sa.String(length=32), nullable=False),
        sa.Column("timestamp_ms", sa.Integer(), nullable=False),
        sa.Column("linked_line_id", sa.String(length=128), nullable=True),
        sa.Column("linked_clip_id", sa.String(length=128), nullable=True),
        sa.Column("comment", sa.Text(), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("resolved_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_review_annotations_episode_id", "review_annotations", ["episode_id"])

    op.create_table(
        "plugin_usage_logs",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("plugin_id", sa.String(length=128), nullable=False),
        sa.Column("capability", sa.String(length=32), nullable=False),
        sa.Column("project_id", sa.String(length=128), nullable=True),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("latency_ms", sa.Integer(), nullable=False),
        sa.Column("audio_duration_ms", sa.Integer(), nullable=False),
        sa.Column("estimated_cost_usd", sa.Float(), nullable=False),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_plugin_usage_logs_plugin_id", "plugin_usage_logs", ["plugin_id"])


def downgrade() -> None:
    op.drop_index("ix_plugin_usage_logs_plugin_id", table_name="plugin_usage_logs")
    op.drop_table("plugin_usage_logs")
    op.drop_index("ix_review_annotations_episode_id", table_name="review_annotations")
    op.drop_table("review_annotations")
    op.drop_table("effect_presets")
    op.drop_index("ix_plugin_configs_capability", table_name="plugin_configs")
    op.drop_table("plugin_configs")
    op.drop_index("ix_media_assets_kind", table_name="media_assets")
    op.drop_index("ix_media_assets_project_id", table_name="media_assets")
    op.drop_table("media_assets")
    op.drop_index("ix_character_bibles_project_id", table_name="character_bibles")
    op.drop_table("character_bibles")
    op.drop_index("ix_episode_snapshots_episode_id", table_name="episode_snapshots")
    op.drop_table("episode_snapshots")
    op.drop_index("ix_episodes_project_id", table_name="episodes")
    op.drop_table("episodes")
    op.drop_index("ix_projects_mode", table_name="projects")
    op.drop_table("projects")
