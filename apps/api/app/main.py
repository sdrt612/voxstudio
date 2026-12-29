from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import select

from .core.config import Settings, get_settings
from .core.database import build_async_engine, build_session_factory, init_db
from .core.security import get_optional_user, hash_password
from .models.tables import GroupMemberRow, UserGroupRow, UserRow
from .plugins.limiter import BaseConcurrencyLimiter, InMemoryConcurrencyLimiter, ValkeyConcurrencyLimiter
from .plugins.pipeline import PluginPipelineService
from .plugins.registry import PluginRegistryService
from .harness.context import AgentRunController
from .harness.sandbox_manager import SandboxManager
from .routers.agent_chat import router as agent_chat_router
from .routers.sandbox_proxy import router as sandbox_proxy_router
from .routers.agents import router as agents_router
from .routers.auth import router as auth_router
from .routers.health import router as health_router
from .routers.jobs import router as jobs_router
from .routers.media import router as media_router
from .routers.plugins import router as plugins_router, webhook_router as plugins_webhook_router
from .routers.projects import router as projects_router
from .routers.prompts import router as prompts_router
from .routers.render import router as render_router
from .routers.review import router as review_router
from .routers.script import router as script_router
from .routers.workspace import router as workspace_router
from .services.edit_locks import InMemoryEditLockManager, ValkeyEditLockManager
from .services.jobs import AsyncJobService
from .services.prompt_registry import seed_builtin_prompts_and_skills
from .services.storage import InMemoryStorageService, RustFSStorageService, StorageBackend

logger = logging.getLogger(__name__)


async def _ensure_bucket_with_retry(store: StorageBackend, attempts: int = 10, delay_s: float = 1.0) -> None:
    last_exc: Exception | None = None
    for attempt in range(1, attempts + 1):
        try:
            await store.ensure_bucket()
            return
        except Exception as exc:
            last_exc = exc
            if attempt < attempts:
                await asyncio.sleep(delay_s)
    logger.warning("Failed to ensure storage bucket after %d attempts: %s", attempts, last_exc)


async def _seed_default_admin(session_factory, settings: Settings) -> None:
    async with session_factory() as session:
        default_group = await session.get(UserGroupRow, "grp-default")
        if default_group is None:
            session.add(
                UserGroupRow(
                    group_id="grp-default",
                    name="默认制作组",
                    description="系统自动创建的默认部门/制作组",
                    monthly_ai_quota_usd=None,
                    monthly_tts_chars_limit=None,
                    created_at=datetime.now(UTC),
                )
            )
            await session.flush()

        if settings.auto_seed_default_admin:
            existing = (
                await session.execute(
                    select(UserRow).where(UserRow.username == settings.default_admin_username.lower())
                )
            ).scalars().first()
            if existing is None:
                session.add(
                    UserRow(
                        user_id="usr-admin-seed",
                        username=settings.default_admin_username.lower(),
                        display_name="系统管理员",
                        role="admin",
                        password_hash=hash_password(settings.default_admin_password),
                        is_active=True,
                        created_at=datetime.now(UTC),
                    )
                )
                await session.flush()
                gm = (
                    await session.execute(
                        select(GroupMemberRow).where(
                            GroupMemberRow.group_id == "grp-default",
                            GroupMemberRow.user_id == "usr-admin-seed",
                        )
                    )
                ).scalars().first()
                if gm is None:
                    session.add(
                        GroupMemberRow(
                            group_id="grp-default",
                            user_id="usr-admin-seed",
                            group_role="lead",
                            created_at=datetime.now(UTC),
                        )
                    )
        await session.commit()


def _create_storage(settings: Settings) -> StorageBackend:
    if settings.storage_backend == "memory":
        return InMemoryStorageService(bucket=settings.rustfs_bucket)
    return RustFSStorageService(
        endpoint_url=settings.rustfs_endpoint_url,
        access_key=settings.rustfs_access_key,
        secret_key=settings.rustfs_secret_key,
        bucket=settings.rustfs_bucket,
        region=settings.rustfs_region,
    )


def _create_limiter(settings: Settings) -> BaseConcurrencyLimiter:
    if settings.limiter_backend == "memory":
        return InMemoryConcurrencyLimiter()
    return ValkeyConcurrencyLimiter(valkey_url=settings.valkey_url)


def create_app(
    settings: Settings | None = None,
    storage: StorageBackend | None = None,
    limiter: BaseConcurrencyLimiter | None = None,
) -> FastAPI:
    cfg = settings or get_settings()
    if (
        cfg.effective_auth_mode() == "strict"
        and cfg.app_env != "test"
        and cfg.plugin_secret_key.strip() in {"", "dev-change-me-in-production"}
    ):
        raise RuntimeError(
            "Refusing to start in strict auth mode with default/empty PLUGIN_SECRET_KEY. "
            "Set a strong PLUGIN_SECRET_KEY in .env."
        )

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        engine = build_async_engine(cfg.database_url)
        session_factory = build_session_factory(engine)
        store = storage or _create_storage(cfg)
        lim = limiter or _create_limiter(cfg)
        edit_locks = (
            InMemoryEditLockManager()
            if cfg.limiter_backend == "memory"
            else ValkeyEditLockManager(cfg.valkey_url)
        )
        registry = PluginRegistryService(
            limiter=lim,
            secret_key=cfg.plugin_secret_key,
            allow_private_urls=cfg.allow_private_plugin_urls,
            ssrf_allowed_hosts=cfg.ssrf_allowlist(),
        )
        pipeline = PluginPipelineService(
            registry=registry,
            storage=store,
            allow_private_urls=cfg.allow_private_plugin_urls,
            ssrf_allowed_hosts=cfg.ssrf_allowlist(),
        )

        app.state.settings = cfg
        app.state.engine = engine
        app.state.session_factory = session_factory
        app.state.storage = store
        app.state.limiter = lim
        app.state.edit_locks = edit_locks
        app.state.plugin_registry = registry
        app.state.pipeline = pipeline
        app.state.plugin_pipeline = pipeline
        app.state.job_service = AsyncJobService(app.state)
        app.state.agent_run_controller = AgentRunController()
        app.state.sandbox_manager = SandboxManager(cfg, session_factory)
        app.state.sandbox_runs = {}

        await init_db(engine)
        await _ensure_bucket_with_retry(store)
        await _seed_default_admin(session_factory, cfg)
        if cfg.enable_builtin_mocks:
            async with session_factory() as session:
                await registry.seed_builtin_mocks(session)
        async with session_factory() as session:
            await registry.seed_builtin_presets(session)
            await seed_builtin_prompts_and_skills(session)

        reaper_task: asyncio.Task[None] | None = None
        if cfg.sandbox_enabled and cfg.app_env != "test":
            async def _idle_reaper_loop() -> None:
                while True:
                    await asyncio.sleep(60)
                    try:
                        await app.state.sandbox_manager.reap_idle_sandboxes()
                    except Exception as exc:
                        logger.warning("Idle sandbox reaper error: %s", exc)

            reaper_task = asyncio.create_task(_idle_reaper_loop())
        try:
            yield
        finally:
            if reaper_task is not None:
                reaper_task.cancel()
                try:
                    await reaper_task
                except asyncio.CancelledError:
                    pass
            await app.state.sandbox_manager.close_all()
            await edit_locks.close()
            await lim.close()
            await engine.dispose()

    app = FastAPI(
        title="VoxStudio API",
        version="1.0.0",
        description="Plugin-first broadcast audio creation platform core API",
        lifespan=lifespan,
    )
    origins = [o.strip() for o in cfg.cors_origins.split(",") if o.strip()]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins or ["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    auth_deps = [Depends(get_optional_user)]
    app.include_router(health_router)
    app.include_router(auth_router)
    app.include_router(plugins_webhook_router)
    app.include_router(jobs_router, dependencies=auth_deps)
    app.include_router(plugins_router, dependencies=auth_deps)
    app.include_router(prompts_router, dependencies=auth_deps)
    app.include_router(projects_router, dependencies=auth_deps)
    app.include_router(script_router, dependencies=auth_deps)
    app.include_router(media_router, dependencies=auth_deps)
    app.include_router(render_router, dependencies=auth_deps)
    app.include_router(workspace_router, dependencies=auth_deps)
    app.include_router(review_router, dependencies=auth_deps)
    app.include_router(agents_router, dependencies=auth_deps)
    app.include_router(agent_chat_router, dependencies=auth_deps)
    app.include_router(sandbox_proxy_router, dependencies=auth_deps)
    return app


app = create_app()
