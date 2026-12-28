"""Add prompt/skill center, RBAC groups/members/invites, scoped overrides, preferences, and incremental columns.

Revision ID: 0004_prompts_rbac_and_prefs
Revises: 0003_security_jobs_pgvector
Create Date: 2026-12-27 16:45:00
"""
from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0004_prompts_rbac_and_prefs"
down_revision: str | None = "0003_security_jobs_pgvector"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

JSONB_VARIANT = postgresql.JSONB().with_variant(sa.JSON(), "sqlite")


def _has_table(inspector: sa.Inspector, table_name: str) -> bool:
    return table_name in set(inspector.get_table_names())


def _has_column(inspector: sa.Inspector, table_name: str, column_name: str) -> bool:
    if not _has_table(inspector, table_name):
        return False
    return column_name in {col["name"] for col in inspector.get_columns(table_name)}


def _has_index(inspector: sa.Inspector, table_name: str, index_name: str) -> bool:
    if not _has_table(inspector, table_name):
        return False
    return index_name in {idx["name"] for idx in inspector.get_indexes(table_name)}


def _ensure_column(table_name: str, column: sa.Column[object]) -> None:
    inspector = sa.inspect(op.get_bind())
    if _has_table(inspector, table_name) and not _has_column(inspector, table_name, column.name):
        op.add_column(table_name, column)


def _ensure_index(index_name: str, table_name: str, columns: list[str], *, unique: bool = False) -> None:
    inspector = sa.inspect(op.get_bind())
    if _has_table(inspector, table_name) and not _has_index(inspector, table_name, index_name):
        op.create_index(index_name, table_name, columns, unique=unique)


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)

    # 1. Three-Layer Prompt & Skill Center tables
    if not _has_table(inspector, "system_prompts"):
        op.create_table(
            "system_prompts",
            sa.Column("prompt_key", sa.String(length=128), primary_key=True),
            sa.Column("title", sa.String(length=255), nullable=False),
            sa.Column("category", sa.String(length=64), nullable=False),
            sa.Column("description", sa.Text(), nullable=False, server_default=""),
            sa.Column("content", sa.Text(), nullable=False),
            sa.Column("variables_json", JSONB_VARIANT, nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )
    _ensure_index("ix_system_prompts_category", "system_prompts", ["category"])

    if not _has_table(inspector, "creation_skills"):
        op.create_table(
            "creation_skills",
            sa.Column("skill_id", sa.String(length=128), primary_key=True),
            sa.Column("name", sa.String(length=255), nullable=False),
            sa.Column("slug", sa.String(length=128), nullable=False),
            sa.Column("category", sa.String(length=64), nullable=False, server_default="seed_audio"),
            sa.Column("program_formats_json", JSONB_VARIANT, nullable=False),
            sa.Column("description", sa.Text(), nullable=False, server_default=""),
            sa.Column("content_md", sa.Text(), nullable=False),
            sa.Column("tags_json", JSONB_VARIANT, nullable=False),
            sa.Column("is_builtin", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("scope_type", sa.String(length=32), nullable=False, server_default="system"),
            sa.Column("scope_id", sa.String(length=128), nullable=True),
            sa.Column("created_by", sa.String(length=128), nullable=True),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )
    _ensure_column(
        "creation_skills",
        sa.Column("scope_type", sa.String(length=32), nullable=False, server_default="system"),
    )
    _ensure_column("creation_skills", sa.Column("scope_id", sa.String(length=128), nullable=True))
    _ensure_column("creation_skills", sa.Column("created_by", sa.String(length=128), nullable=True))
    _ensure_index("ix_creation_skills_slug", "creation_skills", ["slug"])
    _ensure_index("ix_creation_skills_category", "creation_skills", ["category"])
    _ensure_index("ix_creation_skills_scope_type", "creation_skills", ["scope_type"])
    _ensure_index("ix_creation_skills_scope_id", "creation_skills", ["scope_id"])

    if not _has_table(inspector, "quick_prompt_templates"):
        op.create_table(
            "quick_prompt_templates",
            sa.Column("template_id", sa.String(length=128), primary_key=True),
            sa.Column("name", sa.String(length=255), nullable=False),
            sa.Column("category", sa.String(length=64), nullable=False, server_default="seed_audio"),
            sa.Column("description", sa.Text(), nullable=False, server_default=""),
            sa.Column("template_text", sa.Text(), nullable=False),
            sa.Column("variables_json", JSONB_VARIANT, nullable=False),
            sa.Column("is_builtin", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("scope_type", sa.String(length=32), nullable=False, server_default="system"),
            sa.Column("scope_id", sa.String(length=128), nullable=True),
            sa.Column("created_by", sa.String(length=128), nullable=True),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )
    _ensure_column(
        "quick_prompt_templates",
        sa.Column("scope_type", sa.String(length=32), nullable=False, server_default="system"),
    )
    _ensure_column("quick_prompt_templates", sa.Column("scope_id", sa.String(length=128), nullable=True))
    _ensure_column("quick_prompt_templates", sa.Column("created_by", sa.String(length=128), nullable=True))
    _ensure_index("ix_quick_prompt_templates_category", "quick_prompt_templates", ["category"])
    _ensure_index("ix_quick_prompt_templates_scope_type", "quick_prompt_templates", ["scope_type"])
    _ensure_index("ix_quick_prompt_templates_scope_id", "quick_prompt_templates", ["scope_id"])

    # 2. Private-Cloud RBAC, Groups, Project Members, Invites, Scoped Overrides & Preferences
    inspector = sa.inspect(bind)
    if not _has_table(inspector, "user_groups"):
        op.create_table(
            "user_groups",
            sa.Column("group_id", sa.String(length=128), primary_key=True),
            sa.Column("name", sa.String(length=128), nullable=False),
            sa.Column("description", sa.Text(), nullable=False, server_default=""),
            sa.Column("monthly_ai_quota_usd", sa.Float(), nullable=True),
            sa.Column("monthly_tts_chars_limit", sa.Integer(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )

    if not _has_table(inspector, "group_members"):
        op.create_table(
            "group_members",
            sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
            sa.Column(
                "group_id",
                sa.String(length=128),
                sa.ForeignKey("user_groups.group_id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "user_id",
                sa.String(length=128),
                sa.ForeignKey("users.user_id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("group_role", sa.String(length=32), nullable=False, server_default="member"),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )
    _ensure_index("ix_group_members_group_user", "group_members", ["group_id", "user_id"], unique=True)
    _ensure_index("ix_group_members_user_id", "group_members", ["user_id"])

    if not _has_table(inspector, "project_members"):
        op.create_table(
            "project_members",
            sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
            sa.Column(
                "project_id",
                sa.String(length=128),
                sa.ForeignKey("projects.project_id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "user_id",
                sa.String(length=128),
                sa.ForeignKey("users.user_id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("project_role", sa.String(length=32), nullable=False, server_default="editor"),
            sa.Column("added_by", sa.String(length=128), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )
    _ensure_index("ix_project_members_project_user", "project_members", ["project_id", "user_id"], unique=True)
    _ensure_index("ix_project_members_user_id", "project_members", ["user_id"])

    if not _has_table(inspector, "invite_tokens"):
        op.create_table(
            "invite_tokens",
            sa.Column("token", sa.String(length=128), primary_key=True),
            sa.Column("group_id", sa.String(length=128), nullable=True),
            sa.Column("system_role", sa.String(length=32), nullable=False, server_default="member"),
            sa.Column("project_id", sa.String(length=128), nullable=True),
            sa.Column("project_role", sa.String(length=32), nullable=True),
            sa.Column("created_by", sa.String(length=128), nullable=False),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("used_by", sa.String(length=128), nullable=True),
            sa.Column("used_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )

    if not _has_table(inspector, "system_prompt_overrides"):
        op.create_table(
            "system_prompt_overrides",
            sa.Column("override_id", sa.String(length=128), primary_key=True),
            sa.Column("scope_type", sa.String(length=32), nullable=False),
            sa.Column("scope_id", sa.String(length=128), nullable=False),
            sa.Column("prompt_key", sa.String(length=128), nullable=False),
            sa.Column("content", sa.Text(), nullable=False),
            sa.Column("created_by", sa.String(length=128), nullable=True),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )
    _ensure_index(
        "ix_sys_prompt_override_scope_key",
        "system_prompt_overrides",
        ["scope_type", "scope_id", "prompt_key"],
        unique=True,
    )
    _ensure_index("ix_system_prompt_overrides_scope_type", "system_prompt_overrides", ["scope_type"])
    _ensure_index("ix_system_prompt_overrides_scope_id", "system_prompt_overrides", ["scope_id"])
    _ensure_index("ix_system_prompt_overrides_prompt_key", "system_prompt_overrides", ["prompt_key"])

    if not _has_table(inspector, "user_preferences"):
        op.create_table(
            "user_preferences",
            sa.Column("user_id", sa.String(length=128), primary_key=True),
            sa.Column("keybindings_preset", sa.String(length=32), nullable=False, server_default="default"),
            sa.Column("keybindings_json", JSONB_VARIANT, nullable=False),
            sa.Column("editor_prefs_json", JSONB_VARIANT, nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        )

    # 3. Incremental columns on existing tables
    _ensure_column("projects", sa.Column("cover_s3_key", sa.String(length=512), nullable=True))
    _ensure_column("projects", sa.Column("cover_preset", sa.String(length=64), nullable=True))
    _ensure_column("projects", sa.Column("radio_config_json", JSONB_VARIANT, nullable=True))
    _ensure_column("projects", sa.Column("group_id", sa.String(length=128), nullable=True))
    _ensure_column("projects", sa.Column("owner_id", sa.String(length=128), nullable=True))
    _ensure_column(
        "projects",
        sa.Column("is_shared", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    _ensure_index("ix_projects_group_id", "projects", ["group_id"])
    _ensure_index("ix_projects_owner_id", "projects", ["owner_id"])

    _ensure_column(
        "episodes",
        sa.Column("version", sa.Integer(), nullable=False, server_default="1"),
    )

    _ensure_column("media_assets", sa.Column("owner_id", sa.String(length=128), nullable=True))
    _ensure_column("media_assets", sa.Column("group_id", sa.String(length=128), nullable=True))
    _ensure_column(
        "media_assets",
        sa.Column("visibility", sa.String(length=32), nullable=False, server_default="group"),
    )

    _ensure_column("plugin_usage_logs", sa.Column("user_id", sa.String(length=128), nullable=True))
    _ensure_column("plugin_usage_logs", sa.Column("group_id", sa.String(length=128), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)

    def _drop_cols(table_name: str, cols: list[str], idxs: list[str] | None = None) -> None:
        if not _has_table(inspector, table_name):
            return
        existing_cols = [c for c in cols if _has_column(inspector, table_name, c)]
        existing_idxs = [i for i in (idxs or []) if _has_index(inspector, table_name, i)]
        with op.batch_alter_table(table_name) as batch_op:
            for idx in existing_idxs:
                batch_op.drop_index(idx)
            for col in existing_cols:
                batch_op.drop_column(col)

    _drop_cols("plugin_usage_logs", ["group_id", "user_id"])
    _drop_cols("media_assets", ["visibility", "group_id", "owner_id"])
    _drop_cols("episodes", ["version"])
    _drop_cols(
        "projects",
        ["is_shared", "owner_id", "group_id", "radio_config_json", "cover_preset", "cover_s3_key"],
        ["ix_projects_owner_id", "ix_projects_group_id"],
    )

    for tbl in (
        "user_preferences",
        "system_prompt_overrides",
        "invite_tokens",
        "project_members",
        "group_members",
        "user_groups",
        "quick_prompt_templates",
        "creation_skills",
        "system_prompts",
    ):
        inspector = sa.inspect(bind)
        if _has_table(inspector, tbl):
            op.drop_table(tbl)
