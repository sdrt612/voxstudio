from __future__ import annotations

import base64
from typing import Any

from vox_contracts import AudioProcessOperation, AudioProcessRequest, AudioProcessResponse

from ..base import AudioProcessPlugin
from .audio_gen import generate_pcm24_wav_bytes


class MockAudioProcessPlugin(AudioProcessPlugin):
    """Offline mock for super resolution, denoise, and stem separation."""

    def __init__(
        self,
        plugin_id: str = "mock-audio-process",
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)

    async def process(self, request: AudioProcessRequest) -> AudioProcessResponse:
        sample_rate = request.target_sample_rate or 48000
        if request.operation == AudioProcessOperation.STEM_SEPARATION:
            vocals = generate_pcm24_wav_bytes(
                duration_ms=800,
                freq_hz=330.0,
                amplitude=0.25,
                fade_ms=10,
                sample_rate=sample_rate,
                seed=101,
            )
            accompaniment = generate_pcm24_wav_bytes(
                duration_ms=800,
                freq_hz=110.0,
                amplitude=0.18,
                noise_level=0.01,
                fade_ms=10,
                sample_rate=sample_rate,
                seed=202,
            )
            vocals_b64 = base64.b64encode(vocals).decode("ascii")
            acc_b64 = base64.b64encode(accompaniment).decode("ascii")
            return AudioProcessResponse(
                operation=request.operation,
                output_audio_b64=vocals_b64,
                stems_b64={"vocals": vocals_b64, "accompaniment": acc_b64},
                sample_rate=sample_rate,
                bit_depth=24,
                metadata={"provider": "mock", "plugin_id": self.plugin_id},
            )

        out_wav = (
            base64.b64decode(request.audio_b64)
            if request.audio_b64
            else generate_pcm24_wav_bytes(
                duration_ms=600,
                freq_hz=261.63,
                amplitude=0.22,
                noise_level=0.001,
                fade_ms=10,
                sample_rate=sample_rate,
                seed=303,
            )
        )
        return AudioProcessResponse(
            operation=request.operation,
            output_audio_b64=base64.b64encode(out_wav).decode("ascii"),
            sample_rate=sample_rate,
            bit_depth=24,
            metadata={
                "provider": "mock",
                "plugin_id": self.plugin_id,
                "operation": request.operation.value,
            },
        )
