"""Optional standalone remote VST3 host micro-agent for studio workstations.

Exposes VoxStudio AudioFXPlugin SPI (`GET /health`, `GET /describe`, `POST /render`)
using Spotify Pedalboard. Set `VST3_PLUGIN_PATH` to host a real commercial VST3 plugin;
when unset, falls back cleanly to built-in Pedalboard DSP for verification.
"""
from __future__ import annotations

import base64
import io
import json
import os
from typing import Any

import numpy as np
import soundfile as sf
from fastapi import FastAPI
from pedalboard import Gain, HighpassFilter, LowpassFilter, Pedalboard, Reverb, load_plugin

from vox_contracts import (
    AudioFXDescribeResponse,
    AudioFXRequest,
    AudioFXResponse,
    EffectParameterSpec,
    EffectTier,
)

app = FastAPI(title="VoxStudio Remote VST3 Host Agent", version="0.1.0")

VST3_PLUGIN_PATH = os.environ.get("VST3_PLUGIN_PATH", "")
_LOADED_VST = load_plugin(VST3_PLUGIN_PATH) if VST3_PLUGIN_PATH and os.path.exists(VST3_PLUGIN_PATH) else None


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "agent": "voxstudio-vst-agent",
        "vst_loaded": _LOADED_VST is not None,
        "vst_path": VST3_PLUGIN_PATH or None,
    }


@app.get("/describe", response_model=AudioFXDescribeResponse)
async def describe() -> AudioFXDescribeResponse:
    if _LOADED_VST is not None:
        specs: list[EffectParameterSpec] = []
        for pname, param in _LOADED_VST.parameters.items():
            val = getattr(_LOADED_VST, pname)
            if isinstance(val, (int, float, bool, str)):
                specs.append(
                    EffectParameterSpec(
                        name=pname,
                        label=pname,
                        param_type="bool" if isinstance(val, bool) else "float",
                        default=val,
                        min_value=float(param.min_value) if getattr(param, "min_value", None) is not None else 0.0,
                        max_value=float(param.max_value) if getattr(param, "max_value", None) is not None else 1.0,
                    )
                )
        return AudioFXDescribeResponse(
            plugin_id="remote-vst-agent",
            effect_name=os.path.basename(VST3_PLUGIN_PATH),
            tier=EffectTier.EXTERNAL_VST,
            parameters=specs[:32],
            presets={},
        )

    return AudioFXDescribeResponse(
        plugin_id="remote-vst-agent",
        effect_name="Studio VST3 Host (Pedalboard Fallback)",
        tier=EffectTier.EXTERNAL_VST,
        parameters=[
            EffectParameterSpec(name="low_cut_hz", label="低切频率", param_type="float", default=80.0, min_value=20.0, max_value=800.0, unit="Hz"),
            EffectParameterSpec(name="high_cut_hz", label="高切频率", param_type="float", default=16000.0, min_value=1000.0, max_value=20000.0, unit="Hz"),
            EffectParameterSpec(name="wet_level", label="混响湿声", param_type="float", default=0.15, min_value=0.0, max_value=1.0),
            EffectParameterSpec(name="gain_db", label="输出增益", param_type="float", default=0.0, min_value=-24.0, max_value=12.0, unit="dB"),
        ],
        presets={"studio_warm": {"low_cut_hz": 90.0, "wet_level": 0.12, "gain_db": 0.0}},
    )


@app.post("/render", response_model=AudioFXResponse)
async def render(request: AudioFXRequest) -> AudioFXResponse:
    sr = request.sample_rate or 48000
    if request.audio_b64:
        arr, sr = sf.read(io.BytesIO(base64.b64decode(request.audio_b64)), dtype="float32", always_2d=True)
    else:
        n = int(sr * (request.audition_duration_ms or 1000) / 1000.0)
        t = np.linspace(0, n / sr, n, endpoint=False, dtype=np.float32)
        arr = (0.2 * np.sin(2 * np.pi * 440.0 * t))[:, None]

    if request.audition_start_ms is not None and request.audition_duration_ms is not None:
        s0 = int(round(request.audition_start_ms * sr / 1000.0))
        length = int(round(request.audition_duration_ms * sr / 1000.0))
        if s0 < arr.shape[0]:
            arr = arr[s0 : s0 + length]

    if _LOADED_VST is not None:
        if request.raw_state_b64:
            _LOADED_VST.raw_state = base64.b64decode(request.raw_state_b64)
        for k, v in request.parameters.items():
            if hasattr(_LOADED_VST, k):
                setattr(_LOADED_VST, k, v)
        processed = _LOADED_VST(np.ascontiguousarray(arr.T, dtype=np.float32), sr)
        raw_state_b64 = base64.b64encode(bytes(_LOADED_VST.raw_state)).decode("ascii")
    else:
        board = Pedalboard(
            [
                HighpassFilter(cutoff_frequency_hz=float(request.parameters.get("low_cut_hz", 80.0))),
                LowpassFilter(cutoff_frequency_hz=float(request.parameters.get("high_cut_hz", 16000.0))),
                Reverb(wet_level=float(request.parameters.get("wet_level", 0.15))),
                Gain(gain_db=float(request.parameters.get("gain_db", 0.0))),
            ]
        )
        processed = board(np.ascontiguousarray(arr.T, dtype=np.float32), sr)
        raw_state_b64 = request.raw_state_b64 or base64.b64encode(
            json.dumps(request.parameters, sort_keys=True).encode("utf-8")
        ).decode("ascii")

    out_arr = np.clip(np.ascontiguousarray(processed.T, dtype=np.float32), -1.0, 1.0)
    buf = io.BytesIO()
    sf.write(buf, out_arr, sr, format="WAV", subtype="PCM_24")
    return AudioFXResponse(
        output_audio_b64=base64.b64encode(buf.getvalue()).decode("ascii"),
        raw_state_b64=raw_state_b64,
        sample_rate=sr,
        bit_depth=24,
        duration_ms=int(round(out_arr.shape[0] * 1000.0 / sr)),
        metadata={"agent": "voxstudio-vst-agent", "vst_loaded": _LOADED_VST is not None},
    )
