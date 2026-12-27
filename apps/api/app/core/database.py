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
    from ..models import tables  # noqa: F401

    async with engine.begin() as conn:
        if conn.dialect.name == "postgresql":
            await conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector"))
        await conn.run_sync(SQLModel.metadata.create_all)
        # Idempotent column additions for existing deployments
        if conn.dialect.name == "postgresql":
            await conn.execute(text("ALTER TABLE projects ADD COLUMN IF NOT EXISTS cover_s3_key VARCHAR(512)"))
            await conn.execute(text("ALTER TABLE projects ADD COLUMN IF NOT EXISTS cover_preset VARCHAR(64)"))
            await conn.execute(text("ALTER TABLE projects ADD COLUMN IF NOT EXISTS radio_config_json JSONB"))
        elif conn.dialect.name == "sqlite":
            cols = {
                row[1]
                for row in (await conn.execute(text("PRAGMA table_info(projects)"))).fetchall()
            }
            if "cover_s3_key" not in cols:
                await conn.execute(text("ALTER TABLE projects ADD COLUMN cover_s3_key VARCHAR(512)"))
            if "cover_preset" not in cols:
                await conn.execute(text("ALTER TABLE projects ADD COLUMN cover_preset VARCHAR(64)"))
            if "radio_config_json" not in cols:
                await conn.execute(text("ALTER TABLE projects ADD COLUMN radio_config_json JSON"))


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
