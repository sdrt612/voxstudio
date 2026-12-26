from __future__ import annotations

import random
import time
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import (
    ASRQARequest,
    AudioFXRequest,
    AudioProcessRequest,
    LLMRequest,
    MediaSearchRequest,
    PluginCapability,
    PluginConfig,
    PluginConfigCreate,
    PluginConfigUpdate,
    PluginProviderType,
    TTSRequest,
)
from vox_plugin_sdk import (
    ASRQAPlugin,
    AudioFXPlugin,
    AudioProcessPlugin,
    BasePlugin,
    HttpASRQAPlugin,
    HttpAudioFXPlugin,
    HttpAudioProcessPlugin,
    HttpLLMPlugin,
    HttpMediaSearchPlugin,
    HttpTTSPlugin,
    LLMPlugin,
    MediaSearchPlugin,
    MockASRQAPlugin,
    MockAudioFXPlugin,
    MockAudioProcessPlugin,
    MockLLMPlugin,
    MockMediaSearchPlugin,
    MockTTSPlugin,
    TTSPlugin,
)

from ..models.tables import PluginConfigRow, PluginUsageLogRow
from .limiter import BaseConcurrencyLimiter


class PluginNotFoundError(KeyError):
    pass


class PluginConflictError(ValueError):
    pass


class PluginCapabilityMismatchError(ValueError):
    pass


_MOCK_CATALOG: list[tuple[str, str, PluginCapability]] = [
    ("mock-tts", "Built-in Mock TTS", PluginCapability.TTS),
    ("mock-audio-process", "Built-in Mock Audio Process", PluginCapability.AUDIO_PROCESS),
    ("mock-asr-qa", "Built-in Mock ASR QA", PluginCapability.ASR_QA),
    ("mock-llm", "Built-in Mock LLM", PluginCapability.LLM),
    ("mock-media-search", "Built-in Mock Media Search", PluginCapability.MEDIA_SEARCH),
    ("mock-audio-fx", "Built-in Mock AudioFX", PluginCapability.AUDIO_FX),
]

_MOCK_FACTORIES: dict[PluginCapability, type[BasePlugin]] = {
    PluginCapability.TTS: MockTTSPlugin,
    PluginCapability.AUDIO_PROCESS: MockAudioProcessPlugin,
    PluginCapability.ASR_QA: MockASRQAPlugin,
    PluginCapability.LLM: MockLLMPlugin,
    PluginCapability.MEDIA_SEARCH: MockMediaSearchPlugin,
    PluginCapability.AUDIO_FX: MockAudioFXPlugin,
}

_HTTP_FACTORIES: dict[PluginCapability, type[BasePlugin]] = {
    PluginCapability.TTS: HttpTTSPlugin,
    PluginCapability.AUDIO_PROCESS: HttpAudioProcessPlugin,
    PluginCapability.ASR_QA: HttpASRQAPlugin,
    PluginCapability.LLM: HttpLLMPlugin,
    PluginCapability.MEDIA_SEARCH: HttpMediaSearchPlugin,
    PluginCapability.AUDIO_FX: HttpAudioFXPlugin,
}


def row_to_dto(row: PluginConfigRow) -> PluginConfig:
    return PluginConfig(
        plugin_id=row.plugin_id,
        name=row.name,
        capability=PluginCapability(row.capability),
        provider_type=PluginProviderType(row.provider_type),
        endpoint_url=row.endpoint_url,
        has_api_key=bool(row.api_key),
        auth_header=row.auth_header,
        max_concurrency=row.max_concurrency,
        routing_weight=row.routing_weight,
        timeout_s=row.timeout_s,
        enabled=row.enabled,
        extra_config=dict(row.extra_config_json or {}),
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


class PluginRegistryService:
    def __init__(self, limiter: BaseConcurrencyLimiter) -> None:
        self.limiter = limiter

    async def seed_builtin_mocks(self, session: AsyncSession) -> None:
        now = datetime.now(UTC)
        changed = False
        for plugin_id, name, capability in _MOCK_CATALOG:
            existing = await session.get(PluginConfigRow, plugin_id)
            if existing is None:
                session.add(
                    PluginConfigRow(
                        plugin_id=plugin_id,
                        name=name,
                        capability=capability.value,
                        provider_type=PluginProviderType.MOCK.value,
                        endpoint_url=None,
                        api_key=None,
                        auth_header="Authorization",
                        max_concurrency=8,
                        routing_weight=100,
                        timeout_s=30.0,
                        enabled=True,
                        extra_config_json={"builtin": True},
                        created_at=now,
                        updated_at=now,
                    )
                )
                changed = True
        if changed:
            await session.commit()

    async def list_plugins(
        self,
        session: AsyncSession,
        capability: PluginCapability | None = None,
        enabled: bool | None = None,
    ) -> list[PluginConfig]:
        stmt = select(PluginConfigRow)
        if capability is not None:
            stmt = stmt.where(PluginConfigRow.capability == capability.value)
        if enabled is not None:
            stmt = stmt.where(PluginConfigRow.enabled == enabled)
        stmt = stmt.order_by(PluginConfigRow.capability, PluginConfigRow.plugin_id)
        rows = (await session.execute(stmt)).scalars().all()
        return [row_to_dto(r) for r in rows]

    async def get_plugin_row(self, session: AsyncSession, plugin_id: str) -> PluginConfigRow:
        row = await session.get(PluginConfigRow, plugin_id)
        if row is None:
            raise PluginNotFoundError(f"Plugin '{plugin_id}' not found")
        return row

    async def get_plugin(self, session: AsyncSession, plugin_id: str) -> PluginConfig:
        return row_to_dto(await self.get_plugin_row(session, plugin_id))

    async def create_plugin(self, session: AsyncSession, payload: PluginConfigCreate) -> PluginConfig:
        existing = await session.get(PluginConfigRow, payload.plugin_id)
        if existing is not None:
            raise PluginConflictError(f"Plugin '{payload.plugin_id}' already exists")
        if payload.provider_type == PluginProviderType.HTTP and not payload.endpoint_url:
            raise ValueError("HTTP plugin requires endpoint_url")
        now = datetime.now(UTC)
        row = PluginConfigRow(
            plugin_id=payload.plugin_id,
            name=payload.name,
            capability=payload.capability.value,
            provider_type=payload.provider_type.value,
            endpoint_url=payload.endpoint_url,
            api_key=payload.api_key,
            auth_header=payload.auth_header,
            max_concurrency=payload.max_concurrency,
            routing_weight=payload.routing_weight,
            timeout_s=payload.timeout_s,
            enabled=payload.enabled,
            extra_config_json=dict(payload.extra_config),
            created_at=now,
            updated_at=now,
        )
        session.add(row)
        await session.commit()
        await session.refresh(row)
        return row_to_dto(row)

    async def update_plugin(
        self,
        session: AsyncSession,
        plugin_id: str,
        payload: PluginConfigUpdate,
    ) -> PluginConfig:
        row = await self.get_plugin_row(session, plugin_id)
        updates = payload.model_dump(exclude_unset=True)
        if "extra_config" in updates and updates["extra_config"] is not None:
            row.extra_config_json = dict(updates.pop("extra_config"))
        for field_name, value in updates.items():
            setattr(row, field_name, value)
        row.updated_at = datetime.now(UTC)
        session.add(row)
        await session.commit()
        await session.refresh(row)
        return row_to_dto(row)

    async def delete_plugin(self, session: AsyncSession, plugin_id: str) -> None:
        row = await self.get_plugin_row(session, plugin_id)
        await session.delete(row)
        await session.commit()

    async def resolve_plugin_row(
        self,
        session: AsyncSession,
        capability: PluginCapability,
        plugin_id: str | None = None,
    ) -> PluginConfigRow:
        if plugin_id is not None:
            row = await self.get_plugin_row(session, plugin_id)
            if row.capability != capability.value:
                raise PluginCapabilityMismatchError(
                    f"Plugin '{plugin_id}' has capability '{row.capability}', expected '{capability.value}'"
                )
            if not row.enabled:
                raise ValueError(f"Plugin '{plugin_id}' is disabled")
            return row

        stmt = (
            select(PluginConfigRow)
            .where(PluginConfigRow.capability == capability.value)
            .where(PluginConfigRow.enabled.is_(True))
        )
        rows = (await session.execute(stmt)).scalars().all()
        if not rows:
            raise PluginNotFoundError(f"No enabled plugin registered for capability '{capability.value}'")
        weights = [max(1, r.routing_weight) for r in rows]
        return random.choices(rows, weights=weights, k=1)[0]

    def instantiate_plugin(self, row: PluginConfigRow) -> BasePlugin:
        cap = PluginCapability(row.capability)
        provider = PluginProviderType(row.provider_type)
        if provider == PluginProviderType.MOCK:
            factory = _MOCK_FACTORIES[cap]
            return factory(plugin_id=row.plugin_id, config=dict(row.extra_config_json or {}))
        if provider == PluginProviderType.HTTP:
            if not row.endpoint_url:
                raise ValueError(f"HTTP plugin '{row.plugin_id}' missing endpoint_url")
            http_cls = _HTTP_FACTORIES[cap]
            return http_cls(
                plugin_id=row.plugin_id,
                endpoint_url=row.endpoint_url,
                api_key=row.api_key,
                auth_header=row.auth_header,
                timeout_s=row.timeout_s,
                config=dict(row.extra_config_json or {}),
            )
        raise ValueError(f"Unsupported provider_type '{provider.value}' in Phase 0")

    async def check_plugin_health(self, session: AsyncSession, plugin_id: str) -> dict[str, Any]:
        row = await self.get_plugin_row(session, plugin_id)
        plugin = self.instantiate_plugin(row)
        try:
            return await plugin.health_check()
        finally:
            await plugin.close()

    async def invoke(
        self,
        session: AsyncSession,
        capability: PluginCapability,
        payload: dict[str, Any],
        plugin_id: str | None = None,
        project_id: str | None = None,
        wait_timeout_s: float = 0.0,
    ) -> tuple[str, dict[str, Any]]:
        row = await self.resolve_plugin_row(session, capability, plugin_id=plugin_id)
        plugin = self.instantiate_plugin(row)
        started = time.perf_counter()
        audio_duration_ms = 0
        status = "succeeded"
        error_message: str | None = None

        try:
            async with self.limiter.slot(
                key=row.plugin_id,
                max_concurrency=row.max_concurrency,
                wait_timeout_s=wait_timeout_s,
            ):
                if capability == PluginCapability.TTS:
                    assert isinstance(plugin, TTSPlugin)
                    res = await plugin.synthesize(TTSRequest.model_validate(payload))
                    audio_duration_ms = res.duration_ms
                    result = res.model_dump(mode="json")
                elif capability == PluginCapability.AUDIO_PROCESS:
                    assert isinstance(plugin, AudioProcessPlugin)
                    res = await plugin.process(AudioProcessRequest.model_validate(payload))
                    result = res.model_dump(mode="json")
                elif capability == PluginCapability.ASR_QA:
                    assert isinstance(plugin, ASRQAPlugin)
                    res = await plugin.inspect(ASRQARequest.model_validate(payload))
                    result = res.model_dump(mode="json")
                elif capability == PluginCapability.LLM:
                    assert isinstance(plugin, LLMPlugin)
                    res = await plugin.complete(LLMRequest.model_validate(payload))
                    result = res.model_dump(mode="json")
                elif capability == PluginCapability.MEDIA_SEARCH:
                    assert isinstance(plugin, MediaSearchPlugin)
                    res = await plugin.search(MediaSearchRequest.model_validate(payload))
                    result = res.model_dump(mode="json")
                elif capability == PluginCapability.AUDIO_FX:
                    assert isinstance(plugin, AudioFXPlugin)
                    if payload.get("action") == "describe":
                        res = await plugin.describe()
                        result = res.model_dump(mode="json")
                    else:
                        req_body = {k: v for k, v in payload.items() if k != "action"}
                        res = await plugin.render(AudioFXRequest.model_validate(req_body))
                        audio_duration_ms = res.duration_ms
                        result = res.model_dump(mode="json")
                else:
                    raise ValueError(f"Unsupported capability: {capability}")
            return row.plugin_id, result
        except Exception as exc:
            status = "failed"
            error_message = str(exc)
            raise
        finally:
            await plugin.close()
            latency_ms = int(round((time.perf_counter() - started) * 1000))
            session.add(
                PluginUsageLogRow(
                    plugin_id=row.plugin_id,
                    capability=capability.value,
                    project_id=project_id,
                    status=status,
                    latency_ms=latency_ms,
                    audio_duration_ms=audio_duration_ms,
                    estimated_cost_usd=0.0,
                    error_message=error_message,
                    created_at=datetime.now(UTC),
                )
            )
            await session.commit()
