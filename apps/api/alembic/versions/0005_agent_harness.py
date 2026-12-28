"""Add v3.0 Agent Harness tables (agent_sessions, agent_messages, agent_approvals).

Revision ID: 0005_agent_harness
Revises: 0004_prompts_rbac_and_prefs
Create Date: 2026-12-28 16:05:00
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0005_agent_harness"
down_revision: str | None = "0004_prompts_rbac_and_prefs"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

JSONB_VARIANT = postgresql.JSONB().with_variant(sa.JSON(), "sqlite")


def _has_table(inspector: sa.Inspector, table_name: str) -> bool:
    return table_name in set(inspector.get_table_names())


def _ensure_index(index_name: str, table_name: str, columns: list[str], *, unique: bool = False) -> None:
    inspector = sa.inspect(op.get_bind())
    if not _has_table(inspector, table_name):
        return
    if index_name not in {idx["name"] for idx in inspector.get_indexes(table_name)}:
        op.create_index(index_name, table_name, columns, unique=unique)


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)

    if not _has_table(inspector, "agent_sessions"):
        op.create_table(
            "agent_sessions",
            sa.Column("session_id", sa.String(length=128), primary_key=True),
            sa.Column("project_id", sa.String(length=128), nullable=True),
            sa.Column("episode_id", sa.String(length=128), nullable=True),
            sa.Column("user_id", sa.String(length=128), nullable=False),
            sa.Column("title", sa.String(length=255), nullable=False, server_default="AI 副导演会话"),
            sa.Column("mode", sa.String(length=32), nullable=False, server_default="plan"),
            sa.Column("active_leaf_message_id", sa.String(length=128), nullable=True),
            sa.Column("summary_text", sa.Text(), nullable=True),
            sa.Column("status", sa.String(length=32), nullable=False, server_default="idle"),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )
    _ensure_index("ix_agent_sessions_project_episode", "agent_sessions", ["project_id", "episode_id"])
    _ensure_index("ix_agent_sessions_user_id", "agent_sessions", ["user_id"])

    inspector = sa.inspect(bind)
    if not _has_table(inspector, "agent_messages"):
        op.create_table(
            "agent_messages",
            sa.Column("message_id", sa.String(length=128), primary_key=True),
            sa.Column(
                "session_id",
                sa.String(length=128),
                sa.ForeignKey("agent_sessions.session_id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("parent_id", sa.String(length=128), nullable=True),
            sa.Column("role", sa.String(length=32), nullable=False),
            sa.Column("content", sa.Text(), nullable=False, server_default=""),
            sa.Column("selected_node_ids_json", JSONB_VARIANT, nullable=False),
            sa.Column("tool_calls_json", JSONB_VARIANT, nullable=False),
            sa.Column("tool_result_json", JSONB_VARIANT, nullable=True),
            sa.Column("undo_snapshot_id", sa.String(length=128), nullable=True),
            sa.Column("changed_node_ids_json", JSONB_VARIANT, nullable=False),
            sa.Column("model_plugin_id", sa.String(length=128), nullable=True),
            sa.Column("token_estimate", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )
    _ensure_index("ix_agent_messages_session_id", "agent_messages", ["session_id"])
    _ensure_index("ix_agent_messages_parent_id", "agent_messages", ["parent_id"])

    inspector = sa.inspect(bind)
    if not _has_table(inspector, "agent_approvals"):
        op.create_table(
            "agent_approvals",
            sa.Column("approval_id", sa.String(length=128), primary_key=True),
            sa.Column(
                "session_id",
                sa.String(length=128),
                sa.ForeignKey("agent_sessions.session_id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("message_id", sa.String(length=128), nullable=True),
            sa.Column("tool_name", sa.String(length=128), nullable=False),
            sa.Column("title", sa.String(length=255), nullable=False),
            sa.Column("summary", sa.Text(), nullable=False, server_default=""),
            sa.Column("arguments_json", JSONB_VARIANT, nullable=False),
            sa.Column("estimated_cost_json", JSONB_VARIANT, nullable=False),
            sa.Column("status", sa.String(length=32), nullable=False, server_default="pending"),
            sa.Column("requested_by", sa.String(length=128), nullable=False),
            sa.Column("decided_by", sa.String(length=128), nullable=True),
            sa.Column("decision_note", sa.Text(), nullable=True),
            sa.Column("result_json", JSONB_VARIANT, nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("decided_at", sa.DateTime(timezone=True), nullable=True),
        )
    _ensure_index("ix_agent_approvals_session_id", "agent_approvals", ["session_id"])
    _ensure_index("ix_agent_approvals_status", "agent_approvals", ["status"])


def downgrade() -> None:
    bind = op.get_bind()
    for tbl in ("agent_approvals", "agent_messages", "agent_sessions"):
        inspector = sa.inspect(bind)
        if _has_table(inspector, tbl):
            op.drop_table(tbl)
