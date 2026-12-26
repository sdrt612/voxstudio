"""Add plugin_jobs and render_jobs tables for Phase 1.

Revision ID: 0002_phase1_jobs
Revises: 0001_initial_schema
Create Date: 2026-12-25 14:00:00
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0002_phase1_jobs"
down_revision: str | None = "0001_initial_schema"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

JSONB_VARIANT = postgresql.JSONB().with_variant(sa.JSON(), "sqlite")


def upgrade() -> None:
    op.create_table(
        "plugin_jobs",
        sa.Column("job_id", sa.String(length=128), primary_key=True),
        sa.Column("plugin_id", sa.String(length=128), nullable=False),
        sa.Column("capability", sa.String(length=32), nullable=False),
        sa.Column("project_id", sa.String(length=128), nullable=True),
        sa.Column("episode_id", sa.String(length=128), nullable=True),
        sa.Column("external_job_id", sa.String(length=256), nullable=True),
        sa.Column("poll_url", sa.String(length=512), nullable=True),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("media_asset_id", sa.String(length=128), nullable=True),
        sa.Column("result_json", JSONB_VARIANT, nullable=False),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_plugin_jobs_plugin_id", "plugin_jobs", ["plugin_id"])
    op.create_index("ix_plugin_jobs_status", "plugin_jobs", ["status"])

    op.create_table(
        "render_jobs",
        sa.Column("render_id", sa.String(length=128), primary_key=True),
        sa.Column("episode_id", sa.String(length=128), nullable=False),
        sa.Column("project_id", sa.String(length=128), nullable=True),
        sa.Column("loudness_preset", sa.String(length=32), nullable=False),
        sa.Column("status", sa.String(length=32), nullable=False),
        sa.Column("output_media_asset_id", sa.String(length=128), nullable=True),
        sa.Column("report_json", JSONB_VARIANT, nullable=False),
        sa.Column("error_message", sa.Text(), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_render_jobs_episode_id", "render_jobs", ["episode_id"])


def downgrade() -> None:
    op.drop_index("ix_render_jobs_episode_id", table_name="render_jobs")
    op.drop_table("render_jobs")
    op.drop_index("ix_plugin_jobs_status", table_name="plugin_jobs")
    op.drop_index("ix_plugin_jobs_plugin_id", table_name="plugin_jobs")
    op.drop_table("plugin_jobs")
