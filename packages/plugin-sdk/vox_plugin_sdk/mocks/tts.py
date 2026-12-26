from __future__ import annotations

import base64
from typing import Any

from vox_contracts import TTSRequest, TTSResponse

from ..base import TTSPlugin
from .audio_gen import generate_pcm24_wav_bytes

_EMOTION_FREQ: dict[str, float] = {
    "neutral": 220.0,
    "happy": 293.66,
    "sad": 174.61,
    "angry": 329.63,
    "tense": 261.63,
    "calm": 196.0,
    "whisper": 164.81,
}


class MockTTSPlugin(TTSPlugin):
    """Offline mock TTS producing clean 48kHz/24-bit PCM WAV audio."""

    def __init__(self, plugin_id: str = "mock-tts", config: dict[str, Any] | None = None) -> None:
        super().__init__(plugin_id, config)

    async def synthesize(self, request: TTSRequest) -> TTSResponse:
        if request.target_duration_ms is not None and request.target_duration_ms > 0:
            duration_ms = request.target_duration_ms
        else:
            base_ms = max(400, len(request.text.strip()) * 180)
            duration_ms = max(250, int(round(base_ms / request.speed_factor)))

        freq = _EMOTION_FREQ.get(request.emotion_tag.lower(), 220.0)
        amp = 0.08 if request.emotion_tag.lower() == "whisper" else 0.25
        noise = 0.015 if request.emotion_tag.lower() == "whisper" else 0.002

        wav_bytes = generate_pcm24_wav_bytes(
            duration_ms=duration_ms,
            freq_hz=freq,
            amplitude=amp,
            noise_level=noise,
            fade_ms=10,
            sample_rate=request.sample_rate or 48000,
            channels=1,
            seed=abs(hash(request.text)) % 10000,
        )
        return TTSResponse(
            audio_url=None,
            audio_b64=base64.b64encode(wav_bytes).decode("ascii"),
            duration_ms=duration_ms,
            sample_rate=request.sample_rate or 48000,
            bit_depth=24,
            stems={},
            metadata={
                "provider": "mock",
                "plugin_id": self.plugin_id,
                "voice_id": request.voice_id,
                "emotion_tag": request.emotion_tag,
                "pinyin_overrides_applied": len(request.pinyin_overrides),
            },
        )
