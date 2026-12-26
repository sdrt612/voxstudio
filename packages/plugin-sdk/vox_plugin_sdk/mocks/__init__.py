from __future__ import annotations

from ..base import BasePlugin
from .asr_qa import MockASRQAPlugin
from .audio_fx import MockAudioFXPlugin
from .audio_process import MockAudioProcessPlugin
from .llm import MockLLMPlugin
from .media_search import MockMediaSearchPlugin
from .tts import MockTTSPlugin


def create_default_mock_plugins() -> dict[str, BasePlugin]:
    plugins: list[BasePlugin] = [
        MockTTSPlugin(),
        MockAudioProcessPlugin(),
        MockASRQAPlugin(),
        MockLLMPlugin(),
        MockMediaSearchPlugin(),
        MockAudioFXPlugin(),
    ]
    return {p.plugin_id: p for p in plugins}


__all__ = [
    "MockTTSPlugin",
    "MockAudioProcessPlugin",
    "MockASRQAPlugin",
    "MockLLMPlugin",
    "MockMediaSearchPlugin",
    "MockAudioFXPlugin",
    "create_default_mock_plugins",
]
