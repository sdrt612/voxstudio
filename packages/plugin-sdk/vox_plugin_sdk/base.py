from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Any

from vox_contracts import (
    ASRQARequest,
    ASRQAResponse,
    AudioFXDescribeResponse,
    AudioFXRequest,
    AudioFXResponse,
    AudioProcessRequest,
    AudioProcessResponse,
    LLMRequest,
    LLMResponse,
    MediaSearchRequest,
    MediaSearchResponse,
    PluginCapability,
    TTSRequest,
    TTSResponse,
)


class BasePlugin(ABC):
    """Base contract for every VoxStudio capability provider."""

    capability: PluginCapability

    def __init__(self, plugin_id: str, config: dict[str, Any] | None = None) -> None:
        self.plugin_id = plugin_id
        self.config: dict[str, Any] = dict(config or {})

    async def health_check(self) -> dict[str, Any]:
        return {
            "status": "ok",
            "plugin_id": self.plugin_id,
            "capability": self.capability.value,
        }

    async def close(self) -> None:
        return None


class TTSPlugin(BasePlugin):
    capability = PluginCapability.TTS

    @abstractmethod
    async def synthesize(self, request: TTSRequest) -> TTSResponse:
        raise NotImplementedError


class AudioProcessPlugin(BasePlugin):
    capability = PluginCapability.AUDIO_PROCESS

    @abstractmethod
    async def process(self, request: AudioProcessRequest) -> AudioProcessResponse:
        raise NotImplementedError


class ASRQAPlugin(BasePlugin):
    capability = PluginCapability.ASR_QA

    @abstractmethod
    async def inspect(self, request: ASRQARequest) -> ASRQAResponse:
        raise NotImplementedError


class LLMPlugin(BasePlugin):
    capability = PluginCapability.LLM

    @abstractmethod
    async def complete(self, request: LLMRequest) -> LLMResponse:
        raise NotImplementedError


class MediaSearchPlugin(BasePlugin):
    capability = PluginCapability.MEDIA_SEARCH

    @abstractmethod
    async def search(self, request: MediaSearchRequest) -> MediaSearchResponse:
        raise NotImplementedError


class AudioFXPlugin(BasePlugin):
    capability = PluginCapability.AUDIO_FX

    @abstractmethod
    async def describe(self) -> AudioFXDescribeResponse:
        raise NotImplementedError

    @abstractmethod
    async def render(self, request: AudioFXRequest) -> AudioFXResponse:
        raise NotImplementedError
