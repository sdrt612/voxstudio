from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .core.config import Settings, get_settings
from .core.database import build_async_engine, build_session_factory, init_db
from .plugins.limiter import BaseConcurrencyLimiter, InMemoryConcurrencyLimiter, ValkeyConcurrencyLimiter
from .plugins.pipeline import PluginPipelineService
from .plugins.registry import PluginRegistryService
from .routers.agents import router as agents_router
from .routers.health import router as health_router
from .routers.media import router as media_router
from .routers.plugins import router as plugins_router
from .routers.projects import router as projects_router
from .routers.render import router as render_router
from .routers.review import router as review_router
from .routers.script import router as script_router
from .routers.workspace import router as workspace_router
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

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        engine = build_async_engine(cfg.database_url)
        session_factory = build_session_factory(engine)
        store = storage or _create_storage(cfg)
        lim = limiter or _create_limiter(cfg)
        registry = PluginRegistryService(limiter=lim)
        pipeline = PluginPipelineService(registry=registry, storage=store)

        app.state.settings = cfg
        app.state.engine = engine
        app.state.session_factory = session_factory
        app.state.storage = store
        app.state.limiter = lim
        app.state.plugin_registry = registry
        app.state.pipeline = pipeline
        app.state.plugin_pipeline = pipeline

        await init_db(engine)
        await _ensure_bucket_with_retry(store)
        if cfg.enable_builtin_mocks:
            async with session_factory() as session:
                await registry.seed_builtin_mocks(session)
        try:
            yield
        finally:
            await lim.close()
            await engine.dispose()

    app = FastAPI(
        title="VoxStudio API",
        version="0.1.0",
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
    app.include_router(health_router)
    app.include_router(plugins_router)
    app.include_router(projects_router)
    app.include_router(script_router)
    app.include_router(media_router)
    app.include_router(render_router)
    app.include_router(workspace_router)
    app.include_router(review_router)
    app.include_router(agents_router)
    return app


app = create_app()
