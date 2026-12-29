from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from pydantic import BaseModel, Field

from .common import (
    AssetKind,
    AudioProcessOperation,
    EffectTier,
    PluginCapability,
    PluginProviderType,
)
from .media import CopyrightMetadata
from .script import PinyinOverride, QAReport
from .timeline import EffectParameterSpec


def _utc_now() -> datetime:
    return datetime.now(UTC)


class PluginConfig(BaseModel):
    plugin_id: str
    name: str
    capability: PluginCapability
    provider_type: PluginProviderType
    endpoint_url: str | None = None
    has_api_key: bool = False
    auth_header: str = "Authorization"
    max_concurrency: int = Field(default=4, ge=1, le=256)
    routing_weight: int = Field(default=100, ge=1, le=1000)
    timeout_s: float = Field(default=60.0, gt=0.0)
    enabled: bool = True
    extra_config: dict[str, Any] = Field(default_factory=dict)
    created_at: datetime = Field(default_factory=_utc_now)
    updated_at: datetime = Field(default_factory=_utc_now)


class PluginConfigCreate(BaseModel):
    plugin_id: str
    name: str
    capability: PluginCapability
    provider_type: PluginProviderType = PluginProviderType.HTTP
    endpoint_url: str | None = None
    api_key: str | None = None
    auth_header: str = "Authorization"
    max_concurrency: int = Field(default=4, ge=1, le=256)
    routing_weight: int = Field(default=100, ge=1, le=1000)
    timeout_s: float = Field(default=60.0, gt=0.0)
    enabled: bool = True
    extra_config: dict[str, Any] = Field(default_factory=dict)


class PluginConfigUpdate(BaseModel):
    name: str | None = None
    endpoint_url: str | None = None
    api_key: str | None = None
    auth_header: str | None = None
    max_concurrency: int | None = Field(default=None, ge=1, le=256)
    routing_weight: int | None = Field(default=None, ge=1, le=1000)
    timeout_s: float | None = Field(default=None, gt=0.0)
    enabled: bool | None = None
    extra_config: dict[str, Any] | None = None


class TTSRequest(BaseModel):
    text: str
    pinyin_overrides: list[PinyinOverride] = Field(default_factory=list)
    voice_id: str | None = None
    reference_audio_url: str | None = None
    reference_video_url: str | None = None
    emotion_tag: str = "neutral"
    speed_factor: float = Field(default=1.0, gt=0.0, le=3.0)
    target_duration_ms: int | None = Field(default=None, ge=0)
    sample_rate: int = Field(default=48000, gt=0)
    params: dict[str, Any] = Field(default_factory=dict)


class TTSResponse(BaseModel):
    audio_url: str | None = None
    audio_b64: str | None = None
    duration_ms: int = Field(ge=0)
    sample_rate: int = Field(default=48000, gt=0)
    bit_depth: int = Field(default=24, ge=8, le=32)
    stems: dict[str, str] = Field(default_factory=dict)
    metadata: dict[str, Any] = Field(default_factory=dict)


class AudioProcessRequest(BaseModel):
    operation: AudioProcessOperation
    audio_url: str | None = None
    audio_b64: str | None = None
    target_sample_rate: int = Field(default=48000, gt=0)
    params: dict[str, Any] = Field(default_factory=dict)


class AudioProcessResponse(BaseModel):
    operation: AudioProcessOperation
    output_audio_url: str | None = None
    output_audio_b64: str | None = None
    stems_b64: dict[str, str] = Field(default_factory=dict)
    stems_url: dict[str, str] = Field(default_factory=dict)
    sample_rate: int = Field(default=48000, gt=0)
    bit_depth: int = Field(default=24, ge=8, le=32)
    metadata: dict[str, Any] = Field(default_factory=dict)


class ASRQARequest(BaseModel):
    expected_text: str
    audio_url: str | None = None
    audio_b64: str | None = None
    language: str = "zh"
    params: dict[str, Any] = Field(default_factory=dict)


class ASRQAResponse(BaseModel):
    qa_report: QAReport
    metadata: dict[str, Any] = Field(default_factory=dict)


class LLMChatMessage(BaseModel):
    role: str  # system | user | assistant | tool
    content: str = ""
    tool_calls: list[dict[str, Any]] | None = None
    tool_call_id: str | None = None
    name: str | None = None


class LLMRequest(BaseModel):
    messages: list[LLMChatMessage]
    model: str | None = None
    temperature: float = Field(default=0.3, ge=0.0, le=2.0)
    response_schema: dict[str, Any] | None = None
    tools: list[dict[str, Any]] | None = None
    tool_choice: str | dict[str, Any] | None = None
    params: dict[str, Any] = Field(default_factory=dict)


class LLMResponse(BaseModel):
    content: str
    parsed_json: dict[str, Any] | None = None
    tool_calls: list[dict[str, Any]] = Field(default_factory=list)
    model: str = "mock-llm"
    usage: dict[str, int] = Field(default_factory=dict)


class MediaSearchRequest(BaseModel):
    query: str
    kinds: list[AssetKind] = Field(default_factory=list)
    mood: str | None = None
    limit: int = Field(default=10, ge=1, le=100)
    params: dict[str, Any] = Field(default_factory=dict)


class MediaSearchHit(BaseModel):
    asset_id: str
    title: str
    kind: AssetKind
    preview_url: str | None = None
    download_url: str | None = None
    duration_ms: int = Field(ge=0)
    score: float = Field(default=1.0, ge=0.0, le=1.0)
    mood_tags: list[str] = Field(default_factory=list)
    copyright: CopyrightMetadata


class MediaSearchResponse(BaseModel):
    hits: list[MediaSearchHit] = Field(default_factory=list)
    total: int = Field(default=0, ge=0)


class AudioFXDescribeResponse(BaseModel):
    plugin_id: str
    effect_name: str
    tier: EffectTier
    parameters: list[EffectParameterSpec] = Field(default_factory=list)
    presets: dict[str, dict[str, float | int | str | bool]] = Field(default_factory=dict)


class AudioFXRequest(BaseModel):
    effect_name: str
    audio_url: str | None = None
    audio_b64: str | None = None
    parameters: dict[str, float | int | str | bool] = Field(default_factory=dict)
    raw_state_b64: str | None = None
    audition_start_ms: int | None = Field(default=None, ge=0)
    audition_duration_ms: int | None = Field(default=None, ge=100, le=15000)
    sample_rate: int = Field(default=48000, gt=0)


class AudioFXResponse(BaseModel):
    output_audio_url: str | None = None
    output_audio_b64: str | None = None
    raw_state_b64: str | None = None
    sample_rate: int = Field(default=48000, gt=0)
    bit_depth: int = Field(default=24, ge=8, le=32)
    duration_ms: int = Field(default=0, ge=0)
    metadata: dict[str, Any] = Field(default_factory=dict)


class WebhookEnvelope(BaseModel):
    event_id: str
    plugin_id: str
    capability: PluginCapability
    job_id: str
    status: str  # succeeded | failed | progress
    payload: dict[str, Any] = Field(default_factory=dict)
    error: str | None = None
    sent_at: datetime = Field(default_factory=_utc_now)
