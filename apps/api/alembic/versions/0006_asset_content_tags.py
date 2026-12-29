"""Add structured content_tags_json column to media_assets."""
from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0006_asset_content_tags"
down_revision = "0005_agent_harness"
branch_labels = None
depends_on = None


def _json_type():
    return postgresql.JSONB(astext_type=sa.Text()).with_variant(sa.JSON(), "sqlite")


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    cols = {c["name"] for c in insp.get_columns("media_assets")}
    if "content_tags_json" not in cols:
        op.add_column("media_assets", sa.Column("content_tags_json", _json_type(), nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    cols = {c["name"] for c in insp.get_columns("media_assets")}
    if "content_tags_json" in cols:
        op.drop_column("media_assets", "content_tags_json")
