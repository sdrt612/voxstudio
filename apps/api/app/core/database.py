from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

from sqlalchemy import JSON, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker, create_async_engine
from sqlmodel import SQLModel

JSONBType = JSONB().with_variant(JSON(), "sqlite")


def build_async_engine(database_url: str) -> AsyncEngine:
    connect_args: dict[str, Any] = {}
    if database_url.startswith("sqlite"):
        connect_args["check_same_thread"] = False
    return create_async_engine(database_url, echo=False, future=True, connect_args=connect_args)


def build_session_factory(engine: AsyncEngine) -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)


async def init_db(engine: AsyncEngine) -> None:
    """Bootstrap schema for test/dev environments; Alembic (`alembic upgrade head`) is the formal migration source of truth."""
    from ..models import tables  # noqa: F401

    async with engine.begin() as conn:
        if conn.dialect.name == "postgresql":
            await conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
        await conn.run_sync(SQLModel.metadata.create_all)
        # Skip legacy ALTER fallback when Alembic already manages the schema version
        has_alembic = False
        if conn.dialect.name == "postgresql":
            res = await conn.execute(text("SELECT to_regclass('public.alembic_version')"))
            has_alembic = res.scalar() is not None
        elif conn.dialect.name == "sqlite":
            res = await conn.execute(
                text("SELECT name FROM sqlite_master WHERE type='table' AND name='alembic_version'")
            )
            has_alembic = res.first() is not None
        if has_alembic:
            return
        # Idempotent column additions for pre-0004 deployments not yet stamped with Alembic
        pg_alters = [
            "ALTER TABLE projects ADD COLUMN IF NOT EXISTS cover_s3_key VARCHAR(512)",
            "ALTER TABLE projects ADD COLUMN IF NOT EXISTS cover_preset VARCHAR(64)",
            "ALTER TABLE projects ADD COLUMN IF NOT EXISTS radio_config_json JSONB",
            "ALTER TABLE projects ADD COLUMN IF NOT EXISTS group_id VARCHAR(128)",
            "ALTER TABLE projects ADD COLUMN IF NOT EXISTS owner_id VARCHAR(128)",
            "ALTER TABLE projects ADD COLUMN IF NOT EXISTS is_shared BOOLEAN NOT NULL DEFAULT FALSE",
            "ALTER TABLE episodes ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE episodes ADD COLUMN IF NOT EXISTS workspace_revision INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE episodes ADD COLUMN IF NOT EXISTS active_plan_md TEXT",
            "ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS owner_id VARCHAR(128)",
            "ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS group_id VARCHAR(128)",
            "ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS visibility VARCHAR(32) NOT NULL DEFAULT 'group'",
            "ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS content_tags_json JSONB",
            "ALTER TABLE plugin_usage_logs ADD COLUMN IF NOT EXISTS user_id VARCHAR(128)",
            "ALTER TABLE plugin_usage_logs ADD COLUMN IF NOT EXISTS group_id VARCHAR(128)",
            "ALTER TABLE creation_skills ADD COLUMN IF NOT EXISTS scope_type VARCHAR(32) NOT NULL DEFAULT 'system'",
            "ALTER TABLE creation_skills ADD COLUMN IF NOT EXISTS scope_id VARCHAR(128)",
            "ALTER TABLE creation_skills ADD COLUMN IF NOT EXISTS created_by VARCHAR(128)",
            "ALTER TABLE quick_prompt_templates ADD COLUMN IF NOT EXISTS scope_type VARCHAR(32) NOT NULL DEFAULT 'system'",
            "ALTER TABLE quick_prompt_templates ADD COLUMN IF NOT EXISTS scope_id VARCHAR(128)",
            "ALTER TABLE quick_prompt_templates ADD COLUMN IF NOT EXISTS created_by VARCHAR(128)",
        ]
        sqlite_alters: dict[str, list[tuple[str, str]]] = {
            "projects": [
                ("cover_s3_key", "VARCHAR(512)"),
                ("cover_preset", "VARCHAR(64)"),
                ("radio_config_json", "JSON"),
                ("group_id", "VARCHAR(128)"),
                ("owner_id", "VARCHAR(128)"),
                ("is_shared", "BOOLEAN NOT NULL DEFAULT 0"),
            ],
            "episodes": [
                ("version", "INTEGER NOT NULL DEFAULT 1"),
                ("workspace_revision", "INTEGER NOT NULL DEFAULT 1"),
                ("active_plan_md", "TEXT"),
            ],
            "media_assets": [
                ("owner_id", "VARCHAR(128)"),
                ("group_id", "VARCHAR(128)"),
                ("visibility", "VARCHAR(32) NOT NULL DEFAULT 'group'"),
                ("content_tags_json", "JSON"),
            ],
            "plugin_usage_logs": [
                ("user_id", "VARCHAR(128)"),
                ("group_id", "VARCHAR(128)"),
            ],
            "creation_skills": [
                ("scope_type", "VARCHAR(32) NOT NULL DEFAULT 'system'"),
                ("scope_id", "VARCHAR(128)"),
                ("created_by", "VARCHAR(128)"),
            ],
            "quick_prompt_templates": [
                ("scope_type", "VARCHAR(32) NOT NULL DEFAULT 'system'"),
                ("scope_id", "VARCHAR(128)"),
                ("created_by", "VARCHAR(128)"),
            ],
        }
        if conn.dialect.name == "postgresql":
            for stmt in pg_alters:
                await conn.execute(text(stmt))
        elif conn.dialect.name == "sqlite":
            for tbl, col_defs in sqlite_alters.items():
                cols = {
                    row[1]
                    for row in (await conn.execute(text(f"PRAGMA table_info({tbl})"))).fetchall()
                }
                for col_name, col_type in col_defs:
                    if col_name not in cols:
                        await conn.execute(text(f"ALTER TABLE {tbl} ADD COLUMN {col_name} {col_type}"))


async def check_db_health(engine: AsyncEngine) -> dict[str, Any]:
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
        return {"status": "ok", "dialect": engine.dialect.name}
    except Exception as exc:
        return {"status": "error", "error": str(exc)}


async def yield_session(
    session_factory: async_sessionmaker[AsyncSession],
) -> AsyncIterator[AsyncSession]:
    async with session_factory() as session:
        yield session
