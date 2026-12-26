from __future__ import annotations

import base64
import json
from typing import Any

from vox_contracts import (
    AudioFXDescribeResponse,
    AudioFXRequest,
    AudioFXResponse,
    EffectParameterSpec,
    EffectTier,
)

from ..base import AudioFXPlugin
from .audio_gen import apply_simple_gain_wav, generate_pcm24_wav_bytes, inspect_wav_bytes

_PRESETS: dict[str, dict[str, float | int | str | bool]] = {
    "phone": {"wet_dry_mix": 0.65, "low_cut_hz": 320.0, "high_cut_hz": 3400.0, "gain_db": -1.5},
    "walkie_talkie": {"wet_dry_mix": 0.8, "low_cut_hz": 500.0, "high_cut_hz": 2800.0, "gain_db": -2.0},
    "car": {"wet_dry_mix": 0.35, "low_cut_hz": 80.0, "high_cut_hz": 12000.0, "gain_db": 0.0},
    "hall": {"wet_dry_mix": 0.45, "low_cut_hz": 100.0, "high_cut_hz": 14000.0, "gain_db": -0.5},
    "behind_wall": {"wet_dry_mix": 0.75, "low_cut_hz": 60.0, "high_cut_hz": 900.0, "gain_db": -4.0},
    "memory_echo": {"wet_dry_mix": 0.55, "low_cut_hz": 150.0, "high_cut_hz": 8000.0, "gain_db": -1.0},
}


class MockAudioFXPlugin(AudioFXPlugin):
    """Offline mock AudioFX / VST rack plugin with 6 scene presets and state snapshot support."""

    def __init__(
        self,
        plugin_id: str = "mock-audio-fx",
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)

    async def describe(self) -> AudioFXDescribeResponse:
        return AudioFXDescribeResponse(
            plugin_id=self.plugin_id,
            effect_name="VoxFX Scene & Rack (Mock)",
            tier=EffectTier.BUILTIN_DSP,
            parameters=[
                EffectParameterSpec(
                    name="wet_dry_mix",
                    label="干湿比",
                    param_type="float",
                    default=0.35,
                    min_value=0.0,
                    max_value=1.0,
                    unit="",
                ),
                EffectParameterSpec(
                    name="low_cut_hz",
                    label="低切频率",
                    param_type="float",
                    default=80.0,
                    min_value=20.0,
                    max_value=1000.0,
                    unit="Hz",
                ),
                EffectParameterSpec(
                    name="high_cut_hz",
                    label="高切频率",
                    param_type="float",
                    default=14000.0,
                    min_value=500.0,
                    max_value=20000.0,
                    unit="Hz",
                ),
                EffectParameterSpec(
                    name="gain_db",
                    label="输出增益",
                    param_type="float",
                    default=0.0,
                    min_value=-24.0,
                    max_value=12.0,
                    unit="dB",
                ),
            ],
            presets=_PRESETS,
        )

    async def render(self, request: AudioFXRequest) -> AudioFXResponse:
        sample_rate = request.sample_rate or 48000
        merged_params = dict(_PRESETS.get(request.effect_name, {}))
        merged_params.update(request.parameters)
        gain_db = float(merged_params.get("gain_db", 0.0))

        if request.audio_b64:
            in_wav = base64.b64decode(request.audio_b64)
            out_wav = apply_simple_gain_wav(in_wav, gain_db=gain_db)
        else:
            dur = request.audition_duration_ms or 1000
            out_wav = generate_pcm24_wav_bytes(
                duration_ms=dur,
                freq_hz=392.0,
                amplitude=0.22,
                fade_ms=10,
                sample_rate=sample_rate,
                seed=505,
            )
            out_wav = apply_simple_gain_wav(out_wav, gain_db=gain_db)

        info = inspect_wav_bytes(out_wav)
        if request.raw_state_b64:
            raw_state_b64 = request.raw_state_b64
        else:
            snapshot = {"effect_name": request.effect_name, "parameters": merged_params}
            raw_state_b64 = base64.b64encode(
                json.dumps(snapshot, sort_keys=True).encode("utf-8")
            ).decode("ascii")

        return AudioFXResponse(
            output_audio_b64=base64.b64encode(out_wav).decode("ascii"),
            raw_state_b64=raw_state_b64,
            sample_rate=info["sample_rate"],
            bit_depth=info["bit_depth"],
            duration_ms=info["duration_ms"],
            metadata={
                "provider": "mock",
                "plugin_id": self.plugin_id,
                "effect_name": request.effect_name,
                "audition_start_ms": request.audition_start_ms,
                "audition_duration_ms": request.audition_duration_ms,
            },
        )
