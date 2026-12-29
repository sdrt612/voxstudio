from __future__ import annotations

import random
import time
from collections.abc import Iterable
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
    MINIMAX_LLM_DEFAULT_ENDPOINT,
    MINIMAX_LLM_DEFAULT_MODEL,
    MINIMAX_TTS_DEFAULT_ENDPOINT,
    MINIMAX_TTS_DEFAULT_MODEL,
    MINIMAX_TTS_DEFAULT_VOICE,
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
    MiniMaxLLMPlugin,
    MiniMaxTTSPlugin,
    MockASRQAPlugin,
    MockAudioFXPlugin,
    MockAudioProcessPlugin,
    MockLLMPlugin,
    MockMediaSearchPlugin,
    MockTTSPlugin,
    SILICONFLOW_ASR_DEFAULT_ENDPOINT,
    SILICONFLOW_ASR_DEFAULT_MODEL,
    SiliconFlowASRQAPlugin,
    TTSPlugin,
)

from ..core.security import decrypt_secret, encrypt_secret, validate_external_url
from ..models.tables import PluginConfigRow, PluginUsageLogRow, ProjectRow, UserGroupRow
from sqlalchemy import func
from .limiter import BaseConcurrencyLimiter


class PluginNotFoundError(KeyError):
    pass


class PluginConflictError(ValueError):
    pass


class PluginCapabilityMismatchError(ValueError):
    pass


_MOCK_CATALOG: list[tuple[str, str, PluginCapability, dict[str, float]]] = [
    ("mock-tts", "Built-in Mock TTS", PluginCapability.TTS, {"per_1k_chars_usd": 0.002, "per_audio_second_usd": 0.0005}),
    ("mock-audio-process", "Built-in Mock Audio Process", PluginCapability.AUDIO_PROCESS, {"per_call_usd": 0.0005}),
    ("mock-asr-qa", "Built-in Mock ASR QA", PluginCapability.ASR_QA, {"per_call_usd": 0.0003}),
    ("mock-llm", "Built-in Mock LLM", PluginCapability.LLM, {"per_1k_chars_usd": 0.001, "per_call_usd": 0.0001}),
    ("mock-media-search", "Built-in Mock Media Search", PluginCapability.MEDIA_SEARCH, {"per_call_usd": 0.0001}),
    ("mock-audio-fx", "Built-in Mock AudioFX", PluginCapability.AUDIO_FX, {"per_audio_second_usd": 0.0004}),
]

_BUILTIN_PROVIDER_PRESETS: list[dict[str, Any]] = [
    {
        "plugin_id": "minimax-llm",
        "name": "MiniMax M Plan LLM",
        "capability": PluginCapability.LLM,
        "endpoint_url": MINIMAX_LLM_DEFAULT_ENDPOINT,
        "max_concurrency": 4,
        "routing_weight": 200,
        "timeout_s": 90.0,
        "extra_config": {
            "builtin_preset": True,
            "provider_group": "minimax",
            "adapter": "minimax_llm",
            "model": MINIMAX_LLM_DEFAULT_MODEL,
            "reasoning_effort": "low",
            "pricing": {"per_1k_chars_usd": 0.0003, "per_call_usd": 0.0},
        },
    },
    {
        "plugin_id": "minimax-tts",
        "name": "MiniMax M Plan TTS",
        "capability": PluginCapability.TTS,
        "endpoint_url": MINIMAX_TTS_DEFAULT_ENDPOINT,
        "max_concurrency": 4,
        "routing_weight": 240,
        "timeout_s": 90.0,
        "extra_config": {
            "builtin_preset": True,
            "provider_group": "minimax",
            "adapter": "minimax_tts",
            "model": MINIMAX_TTS_DEFAULT_MODEL,
            "default_voice_id": MINIMAX_TTS_DEFAULT_VOICE,
            "audio_format": "wav",
            "sample_rate": 44100,
            "language_boost": "Chinese",
            "default_vol": 1.0,
            "default_pitch": 0,
            "pricing": {"per_1k_chars_usd": 0.035, "per_call_usd": 0.0},
        },
    },
    {
        "plugin_id": "jimeng-seed-audio",
        "name": "即梦 Seed Audio 1.5",
        "capability": PluginCapability.TTS,
        "endpoint_url": "http://host.docker.internal:9105",
        "max_concurrency": 2,
        "routing_weight": 200,
        "timeout_s": 360.0,
        "extra_config": {
            "builtin_preset": True,
            "provider_group": "jimeng",
            "adapter": "jimeng_cli",
            "model": "seed_audio_v1_5",
            "default_scenario": "omni-dubbing",
            "supports_omni_scene": True,
            "max_ref_audios": 6,
            "supports_video_ref": True,
            "max_credits_tts": 50,
            "pricing": {"per_call_usd": 0.0},
        },
    },
    {
        "plugin_id": "jimeng-seed-music",
        "name": "即梦 SeedMusic 1.0 Preview",
        "capability": PluginCapability.MEDIA_SEARCH,
        "endpoint_url": "http://host.docker.internal:9105",
        "max_concurrency": 2,
        "routing_weight": 180,
        "timeout_s": 360.0,
        "extra_config": {
            "builtin_preset": True,
            "provider_group": "jimeng",
            "adapter": "jimeng_cli",
            "model": "seed_music_1.0",
            "duration_min_s": 30,
            "duration_max_s": 360,
            "max_credits_music": 100,
            "explicit_only": True,
            "pricing": {"per_call_usd": 0.0},
        },
    },
    {
        "plugin_id": "siliconflow-asr-qa",
        "name": "硅基流动 Qwen3-ASR-1.7B",
        "capability": PluginCapability.ASR_QA,
        "endpoint_url": SILICONFLOW_ASR_DEFAULT_ENDPOINT,
        "max_concurrency": 4,
        "routing_weight": 200,
        "timeout_s": 60.0,
        "extra_config": {
            "builtin_preset": True,
            "provider_group": "siliconflow",
            "adapter": "siliconflow_asr",
            "model": SILICONFLOW_ASR_DEFAULT_MODEL,
            "pricing": {"per_audio_second_usd": 0.0001, "per_call_usd": 0.0},
        },
    },
    {
        "plugin_id": "cpu-audio-process",
        "name": "轻量 CPU 音频处理（降噪/人声清晰/分轨）",
        "capability": PluginCapability.AUDIO_PROCESS,
        "endpoint_url": "http://host.docker.internal:9106",
        "max_concurrency": 4,
        "routing_weight": 200,
        "timeout_s": 120.0,
        "extra_config": {
            "builtin_preset": True,
            "provider_group": "cpu_audio_process",
            "adapter": "http",
            "operations": ["denoise", "super_resolution", "stem_separation"],
            "pricing": {"per_call_usd": 0.0},
        },
    },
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


def _count_request_chars(capability: PluginCapability, payload: dict[str, Any]) -> int:
    if capability == PluginCapability.TTS:
        return len(str(payload.get("text") or ""))
    if capability == PluginCapability.LLM:
        msgs = payload.get("messages") or []
        return sum(len(str(m.get("content") or "")) for m in msgs if isinstance(m, dict))
    if capability == PluginCapability.ASR_QA:
        return len(str(payload.get("expected_text") or ""))
    return 0


def estimate_call_cost_usd(
    row: PluginConfigRow,
    capability: PluginCapability,
    payload: dict[str, Any],
    audio_duration_ms: int,
) -> float:
    extra = row.extra_config_json or {}
    pricing = extra.get("pricing")
    if not isinstance(pricing, dict):
        return 0.0
    cost = float(pricing.get("per_call_usd", 0.0) or 0.0)
    per_1k = float(pricing.get("per_1k_chars_usd", 0.0) or 0.0)
    if per_1k > 0:
        cost += (_count_request_chars(capability, payload) / 1000.0) * per_1k
    per_sec = float(pricing.get("per_audio_second_usd", 0.0) or 0.0)
    if per_sec > 0 and audio_duration_ms > 0:
        cost += (audio_duration_ms / 1000.0) * per_sec
    return round(max(0.0, cost), 6)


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
    def __init__(
        self,
        limiter: BaseConcurrencyLimiter,
        *,
        secret_key: str = "dev-change-me-in-production",
        allow_private_urls: bool = False,
        ssrf_allowed_hosts: Iterable[str] = (),
    ) -> None:
        self.limiter = limiter
        self.secret_key = secret_key
        self.allow_private_urls = allow_private_urls
        self.ssrf_allowed_hosts = tuple(ssrf_allowed_hosts)

    def _validate_endpoint(self, url: str | None) -> str | None:
        if not url:
            return url
        return validate_external_url(
            url,
            allow_private=self.allow_private_urls,
            allowed_hosts=self.ssrf_allowed_hosts,
        )

    async def seed_builtin_mocks(self, session: AsyncSession) -> None:
        now = datetime.now(UTC)
        changed = False
        for plugin_id, name, capability, default_pricing in _MOCK_CATALOG:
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
                        extra_config_json={"builtin": True, "pricing": default_pricing},
                        created_at=now,
                        updated_at=now,
                    )
                )
                changed = True
            elif "pricing" not in (existing.extra_config_json or {}):
                extra = dict(existing.extra_config_json or {})
                extra["pricing"] = default_pricing
                existing.extra_config_json = extra
                session.add(existing)
                changed = True
        if changed:
            await session.commit()

    async def seed_builtin_presets(self, session: AsyncSession) -> None:
        """Seed preconfigured external provider presets (disabled until user supplies API key)."""
        now = datetime.now(UTC)
        changed = False
        for spec in _BUILTIN_PROVIDER_PRESETS:
            existing = await session.get(PluginConfigRow, spec["plugin_id"])
            if existing is None:
                session.add(
                    PluginConfigRow(
                        plugin_id=spec["plugin_id"],
                        name=spec["name"],
                        capability=spec["capability"].value,
                        provider_type=PluginProviderType.HTTP.value,
                        endpoint_url=spec["endpoint_url"],
                        api_key=None,
                        auth_header="Authorization",
                        max_concurrency=int(spec["max_concurrency"]),
                        routing_weight=int(spec["routing_weight"]),
                        timeout_s=float(spec["timeout_s"]),
                        enabled=False,
                        extra_config_json=dict(spec["extra_config"]),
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
        safe_endpoint = (
            self._validate_endpoint(payload.endpoint_url)
            if payload.provider_type == PluginProviderType.HTTP
            else payload.endpoint_url
        )
        now = datetime.now(UTC)
        row = PluginConfigRow(
            plugin_id=payload.plugin_id,
            name=payload.name,
            capability=payload.capability.value,
            provider_type=payload.provider_type.value,
            endpoint_url=safe_endpoint,
            api_key=encrypt_secret(payload.api_key, self.secret_key),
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
        if "endpoint_url" in updates and updates["endpoint_url"] is not None:
            updates["endpoint_url"] = self._validate_endpoint(updates["endpoint_url"])
        if "api_key" in updates:
            updates["api_key"] = encrypt_secret(updates["api_key"], self.secret_key)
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

    def decrypt_api_key(self, row: PluginConfigRow) -> str | None:
        return decrypt_secret(row.api_key, self.secret_key)

    async def resolve_plugin_row(
        self,
        session: AsyncSession,
        capability: PluginCapability,
        plugin_id: str | None = None,
        payload: dict[str, Any] | None = None,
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
        # Exclude explicit-only / generative-only plugins (e.g. jimeng-seed-music) from default auto-routing.
        auto_rows = [
            r
            for r in rows
            if not bool((r.extra_config_json or {}).get("explicit_only"))
            and not (
                capability == PluginCapability.MEDIA_SEARCH
                and str((r.extra_config_json or {}).get("adapter") or "").strip().lower() == "jimeng_cli"
            )
        ]
        candidates = auto_rows or rows
        # Prefer real (non-mock) enabled plugins when no explicit plugin_id is requested.
        non_mock = [r for r in candidates if r.provider_type != PluginProviderType.MOCK.value]
        pool = non_mock or candidates

        # Smart TTS routing: omni_scene / ref audio -> jimeng-seed-audio; per_line / MiniMax voice ID -> minimax-tts
        if capability == PluginCapability.TTS and len(pool) > 1 and isinstance(payload, dict):
            params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
            is_omni = (
                params.get("mode") == "omni_scene"
                or params.get("scenario") == "omni-dubbing"
                or bool(params.get("reference_audios"))
                or bool(payload.get("reference_video_url"))
            )
            voice_id = str(payload.get("voice_id") or "").strip()
            is_minimax_voice = voice_id.startswith(("male-", "female-", "audiobook_", "presenter_"))
            if is_omni:
                omni_pool = [
                    r for r in pool if str((r.extra_config_json or {}).get("adapter") or "") == "jimeng_cli"
                ]
                if omni_pool:
                    return omni_pool[0]
            else:
                mm_pool = [
                    r for r in pool if str((r.extra_config_json or {}).get("adapter") or "") == "minimax_tts"
                ]
                if mm_pool and (is_minimax_voice or not is_omni):
                    return mm_pool[0]

        weights = [max(1, r.routing_weight) for r in pool]
        return random.choices(pool, weights=weights, k=1)[0]

    def instantiate_plugin(self, row: PluginConfigRow) -> BasePlugin:
        cap = PluginCapability(row.capability)
        provider = PluginProviderType(row.provider_type)
        if provider == PluginProviderType.MOCK:
            factory = _MOCK_FACTORIES[cap]
            return factory(plugin_id=row.plugin_id, config=dict(row.extra_config_json or {}))
        if provider == PluginProviderType.HTTP:
            if not row.endpoint_url:
                raise ValueError(f"HTTP plugin '{row.plugin_id}' missing endpoint_url")
            safe_url = self._validate_endpoint(row.endpoint_url)
            extra = dict(row.extra_config_json or {})
            adapter = str(extra.get("adapter") or "").strip().lower()
            if cap == PluginCapability.LLM and adapter == "minimax_llm":
                return MiniMaxLLMPlugin(
                    plugin_id=row.plugin_id,
                    endpoint_url=safe_url or row.endpoint_url,
                    api_key=self.decrypt_api_key(row),
                    auth_header=row.auth_header,
                    timeout_s=row.timeout_s,
                    config=extra,
                )
            if cap == PluginCapability.TTS and adapter == "minimax_tts":
                return MiniMaxTTSPlugin(
                    plugin_id=row.plugin_id,
                    endpoint_url=safe_url or row.endpoint_url,
                    api_key=self.decrypt_api_key(row),
                    auth_header=row.auth_header,
                    timeout_s=row.timeout_s,
                    config=extra,
                )
            if cap == PluginCapability.ASR_QA and adapter == "siliconflow_asr":
                return SiliconFlowASRQAPlugin(
                    plugin_id=row.plugin_id,
                    endpoint_url=safe_url or row.endpoint_url,
                    api_key=self.decrypt_api_key(row),
                    auth_header=row.auth_header,
                    timeout_s=row.timeout_s,
                    config=extra,
                )
            http_cls = _HTTP_FACTORIES[cap]
            return http_cls(
                plugin_id=row.plugin_id,
                endpoint_url=safe_url or row.endpoint_url,
                api_key=self.decrypt_api_key(row),
                auth_header=row.auth_header,
                timeout_s=row.timeout_s,
                config=extra,
            )
        raise ValueError(f"Unsupported provider_type '{provider.value}'")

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
        user_id: str | None = None,
        group_id: str | None = None,
        wait_timeout_s: float = 0.0,
    ) -> tuple[str, dict[str, Any]]:
        eff_group_id = group_id
        if not eff_group_id and project_id:
            proj = await session.get(ProjectRow, project_id)
            if proj is not None:
                eff_group_id = proj.group_id
        row = await self.resolve_plugin_row(session, capability, plugin_id=plugin_id, payload=payload)
        if eff_group_id and row.provider_type != PluginProviderType.MOCK.value:
            grp = await session.get(UserGroupRow, eff_group_id)
            if grp is not None and grp.monthly_ai_quota_usd is not None:
                month_start = datetime.now(UTC).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
                spent = float(
                    (
                        await session.execute(
                            select(func.coalesce(func.sum(PluginUsageLogRow.estimated_cost_usd), 0.0)).where(
                                PluginUsageLogRow.group_id == eff_group_id,
                                PluginUsageLogRow.created_at >= month_start,
                            )
                        )
                    ).scalar_one()
                    or 0.0
                )
                if spent >= grp.monthly_ai_quota_usd:
                    raise ConcurrencyLimitExceeded(
                        f"用户组「{grp.name}」本月 AI 额度已达上限（${spent:.2f} / ${grp.monthly_ai_quota_usd:.2f}）"
                    )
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
            cost_usd = estimate_call_cost_usd(row, capability, payload, audio_duration_ms)
            session.add(
                PluginUsageLogRow(
                    plugin_id=row.plugin_id,
                    capability=capability.value,
                    project_id=project_id,
                    user_id=user_id,
                    group_id=eff_group_id,
                    status=status,
                    latency_ms=latency_ms,
                    audio_duration_ms=audio_duration_ms,
                    estimated_cost_usd=cost_usd,
                    error_message=error_message,
                    created_at=datetime.now(UTC),
                )
            )
            await session.commit()
