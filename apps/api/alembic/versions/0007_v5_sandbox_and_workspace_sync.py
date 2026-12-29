"""v5.0 per-user audio sandbox pool, audio QA reports, and episode workspace revision/plan."""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0007_v5_sandbox_workspace"
down_revision = "0006_asset_content_tags"
branch_labels = None
depends_on = None


def _json_type():
    return postgresql.JSONB(astext_type=sa.Text()).with_variant(sa.JSON(), "sqlite")


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    ep_cols = {c["name"] for c in insp.get_columns("episodes")}
    if "workspace_revision" not in ep_cols:
        op.add_column(
            "episodes",
            sa.Column("workspace_revision", sa.Integer(), nullable=False, server_default="1"),
        )
    if "active_plan_md" not in ep_cols:
        op.add_column(
            "episodes",
            sa.Column("active_plan_md", sa.Text(), nullable=True),
        )

    existing_tables = set(insp.get_table_names())
    if "sandbox_instances" not in existing_tables:
        op.create_table(
            "sandbox_instances",
            sa.Column("sandbox_id", sa.String(length=128), primary_key=True),
            sa.Column("user_id", sa.String(length=128), nullable=False),
            sa.Column("container_id", sa.String(length=256), nullable=True),
            sa.Column("status", sa.String(length=32), nullable=False, server_default="stopped"),
            sa.Column("active_episode_id", sa.String(length=128), nullable=True),
            sa.Column("cpu_limit", sa.Float(), nullable=False, server_default="2.0"),
            sa.Column("memory_limit_mb", sa.Integer(), nullable=False, server_default="2048"),
            sa.Column("disk_used_mb", sa.Float(), nullable=False, server_default="0.0"),
            sa.Column("last_active_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )
        op.create_index("ix_sandbox_instances_user_id", "sandbox_instances", ["user_id"], unique=True)
        op.create_index("ix_sandbox_instances_status", "sandbox_instances", ["status"])

    if "audio_qa_reports" not in existing_tables:
        op.create_table(
            "audio_qa_reports",
            sa.Column("report_id", sa.String(length=128), primary_key=True),
            sa.Column(
                "episode_id",
                sa.String(length=128),
                sa.ForeignKey("episodes.episode_id", ondelete="CASCADE"),
                nullable=True,
            ),
            sa.Column("asset_id", sa.String(length=128), nullable=True),
            sa.Column("node_id", sa.String(length=128), nullable=True),
            sa.Column("passed", sa.Boolean(), nullable=False, server_default=sa.text("true")),
            sa.Column("lufs", sa.Float(), nullable=True),
            sa.Column("true_peak_dbtp", sa.Float(), nullable=True),
            sa.Column("duration_sec", sa.Float(), nullable=True),
            sa.Column("asr_text", sa.Text(), nullable=True),
            sa.Column("cer_ratio", sa.Float(), nullable=True),
            sa.Column("issues_json", _json_type(), nullable=False),
            sa.Column("auto_fix_attempts", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )
        op.create_index("ix_audio_qa_reports_episode_id", "audio_qa_reports", ["episode_id"])
        op.create_index("ix_audio_qa_reports_asset_id", "audio_qa_reports", ["asset_id"])


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    existing_tables = set(insp.get_table_names())
    if "audio_qa_reports" in existing_tables:
        op.drop_index("ix_audio_qa_reports_asset_id", table_name="audio_qa_reports")
        op.drop_index("ix_audio_qa_reports_episode_id", table_name="audio_qa_reports")
        op.drop_table("audio_qa_reports")
    if "sandbox_instances" in existing_tables:
        op.drop_index("ix_sandbox_instances_status", table_name="sandbox_instances")
        op.drop_index("ix_sandbox_instances_user_id", table_name="sandbox_instances")
        op.drop_table("sandbox_instances")
    ep_cols = {c["name"] for c in insp.get_columns("episodes")}
    if "active_plan_md" in ep_cols:
        op.drop_column("episodes", "active_plan_md")
    if "workspace_revision" in ep_cols:
        op.drop_column("episodes", "workspace_revision")
