"""Optional standalone remote VST3 host micro-agent for studio workstations.

Exposes VoxStudio AudioFXPlugin SPI (`GET /health`, `GET /plugins`, `GET /describe`, `POST /render`)
using Spotify Pedalboard. Supports multiple registered VST3 plugins (`VST3_PLUGINS_JSON` or
`VST3_PLUGIN_PATH`), guards stateful native VST3 instances with per-plugin `asyncio.Lock`
to prevent concurrent corruption/crashes, and supports optional process isolation via
`VST_ISOLATE_PROCESS=true`.
"""
from __future__ import annotations

import asyncio
import base64
import io
import json
import os
from concurrent.futures import ProcessPoolExecutor
from typing import Any

import numpy as np
import soundfile as sf
from fastapi import FastAPI, HTTPException, Query
from pedalboard import Gain, HighpassFilter, LowpassFilter, Pedalboard, Reverb, load_plugin

from vox_contracts import (
    AudioFXDescribeResponse,
    AudioFXRequest,
    AudioFXResponse,
    EffectParameterSpec,
    EffectTier,
)

app = FastAPI(title="VoxStudio Remote VST3 Host Agent", version="1.0.0")


class _VSTPluginPool:
    """Thread/async-safe registry of loaded VST3 plugins with per-plugin locks."""

    def __init__(self) -> None:
        self._paths: dict[str, str] = {}
        self._plugins: dict[str, Any] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._executor: ProcessPoolExecutor | None = None
        self.isolate_process = os.environ.get("VST_ISOLATE_PROCESS", "false").lower() in {"1", "true", "yes"}
        self._load_configured()

    def _load_configured(self) -> None:
        raw_map = os.environ.get("VST3_PLUGINS_JSON", "").strip()
        if raw_map:
            parsed = json.loads(raw_map)
            if isinstance(parsed, dict):
                for name, path in parsed.items():
                    self._paths[str(name)] = str(path)
        single = os.environ.get("VST3_PLUGIN_PATH", "").strip()
        if single:
            name = os.path.basename(single)
            self._paths.setdefault("default", single)
            self._paths.setdefault(name, single)

        if self.isolate_process:
            workers = max(1, int(os.environ.get("VST_WORKERS", "2")))
            self._executor = ProcessPoolExecutor(max_workers=workers)
            return

        for name, path in self._paths.items():
            if path and os.path.exists(path):
                self._plugins[name] = load_plugin(path)
                self._locks[name] = asyncio.Lock()

    def list_plugins(self) -> list[dict[str, Any]]:
        out = []
        for name, path in self._paths.items():
            out.append(
                {
                    "name": name,
                    "path": path,
                    "loaded": name in self._plugins,
                    "isolated": self.isolate_process,
                }
            )
        return out

    def get_lock(self, key: str) -> asyncio.Lock:
        lock = self._locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._locks[key] = lock
        return lock

    def resolve(self, plugin_name: str | None) -> tuple[str, Any | None, str | None]:
        if not self._paths:
            return "fallback", None, None
        key = plugin_name if (plugin_name and plugin_name in self._paths) else next(iter(self._paths))
        return key, self._plugins.get(key), self._paths.get(key)


_POOL = _VSTPluginPool()


def _render_fallback_pedalboard(
    arr: np.ndarray,
    sr: int,
    parameters: dict[str, Any],
    raw_state_b64: str | None,
) -> tuple[np.ndarray, str]:
    board = Pedalboard(
        [
            HighpassFilter(cutoff_frequency_hz=float(parameters.get("low_cut_hz", 80.0))),
            LowpassFilter(cutoff_frequency_hz=float(parameters.get("high_cut_hz", 16000.0))),
            Reverb(wet_level=float(parameters.get("wet_level", 0.15))),
            Gain(gain_db=float(parameters.get("gain_db", 0.0))),
        ]
    )
    processed = board(np.ascontiguousarray(arr.T, dtype=np.float32), sr)
    out_state = raw_state_b64 or base64.b64encode(
        json.dumps(parameters, sort_keys=True).encode("utf-8")
    ).decode("ascii")
    return processed, out_state


def _render_isolated_vst(
    plugin_path: str,
    audio_bytes: bytes,
    sr: int,
    parameters: dict[str, Any],
    raw_state_b64: str | None,
) -> tuple[bytes, str, int]:
    """Executed in an isolated worker process so a native VST3 crash cannot kill the HTTP server."""
    arr, file_sr = sf.read(io.BytesIO(audio_bytes), dtype="float32", always_2d=True)
    use_sr = file_sr or sr
    if plugin_path and os.path.exists(plugin_path):
        plugin = load_plugin(plugin_path)
        if raw_state_b64:
            plugin.raw_state = base64.b64decode(raw_state_b64)
        for k, v in parameters.items():
            if hasattr(plugin, k):
                setattr(plugin, k, v)
        processed = plugin(np.ascontiguousarray(arr.T, dtype=np.float32), use_sr)
        out_state = base64.b64encode(bytes(plugin.raw_state)).decode("ascii")
    else:
        processed, out_state = _render_fallback_pedalboard(arr, use_sr, parameters, raw_state_b64)
    out_arr = np.clip(np.ascontiguousarray(processed.T, dtype=np.float32), -1.0, 1.0)
    buf = io.BytesIO()
    sf.write(buf, out_arr, use_sr, format="WAV", subtype="PCM_24")
    return buf.getvalue(), out_state, use_sr


@app.get("/health")
async def health() -> dict[str, Any]:
    plugins = _POOL.list_plugins()
    return {
        "status": "ok",
        "agent": "voxstudio-vst-agent",
        "vst_loaded": any(p["loaded"] for p in plugins),
        "isolated": _POOL.isolate_process,
        "plugin_count": len(plugins),
    }


@app.get("/plugins")
async def list_plugins() -> dict[str, Any]:
    return {"plugins": _POOL.list_plugins(), "isolated": _POOL.isolate_process}


@app.get("/describe", response_model=AudioFXDescribeResponse)
async def describe(plugin_name: str | None = Query(default=None)) -> AudioFXDescribeResponse:
    key, loaded_vst, path = _POOL.resolve(plugin_name)
    if loaded_vst is not None:
        async with _POOL.get_lock(key):
            specs: list[EffectParameterSpec] = []
            for pname, param in loaded_vst.parameters.items():
                val = getattr(loaded_vst, pname)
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
            effect_name=os.path.basename(path or key),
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

    key, loaded_vst, path = _POOL.resolve(request.effect_name)

    if _POOL.isolate_process and path and _POOL._executor is not None:
        tmp_buf = io.BytesIO()
        sf.write(tmp_buf, np.clip(arr, -1.0, 1.0), sr, format="WAV", subtype="PCM_24")
        loop = asyncio.get_running_loop()
        try:
            wav_bytes, raw_state_b64, out_sr = await loop.run_in_executor(
                _POOL._executor,
                _render_isolated_vst,
                path,
                tmp_buf.getvalue(),
                sr,
                dict(request.parameters),
                request.raw_state_b64,
            )
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f"Isolated VST render failed: {exc}") from exc
        out_info = sf.info(io.BytesIO(wav_bytes))
        return AudioFXResponse(
            output_audio_b64=base64.b64encode(wav_bytes).decode("ascii"),
            raw_state_b64=raw_state_b64,
            sample_rate=out_sr,
            bit_depth=24,
            duration_ms=int(round(out_info.duration * 1000.0)),
            metadata={"agent": "voxstudio-vst-agent", "plugin_key": key, "isolated": True},
        )

    # Guard stateful VST3 instance and parameter mutation with a per-plugin asyncio.Lock
    async with _POOL.get_lock(key):
        if loaded_vst is not None:
            def _run_native() -> tuple[np.ndarray, str]:
                if request.raw_state_b64:
                    loaded_vst.raw_state = base64.b64decode(request.raw_state_b64)
                for k, v in request.parameters.items():
                    if hasattr(loaded_vst, k):
                        setattr(loaded_vst, k, v)
                proc = loaded_vst(np.ascontiguousarray(arr.T, dtype=np.float32), sr)
                return proc, base64.b64encode(bytes(loaded_vst.raw_state)).decode("ascii")

            processed, raw_state_b64 = await asyncio.to_thread(_run_native)
        else:
            processed, raw_state_b64 = await asyncio.to_thread(
                _render_fallback_pedalboard,
                arr,
                sr,
                dict(request.parameters),
                request.raw_state_b64,
            )

    out_arr = np.clip(np.ascontiguousarray(processed.T, dtype=np.float32), -1.0, 1.0)
    buf = io.BytesIO()
    sf.write(buf, out_arr, sr, format="WAV", subtype="PCM_24")
    return AudioFXResponse(
        output_audio_b64=base64.b64encode(buf.getvalue()).decode("ascii"),
        raw_state_b64=raw_state_b64,
        sample_rate=sr,
        bit_depth=24,
        duration_ms=int(round(out_arr.shape[0] * 1000.0 / sr)),
        metadata={
            "agent": "voxstudio-vst-agent",
            "plugin_key": key,
            "vst_loaded": loaded_vst is not None,
            "isolated": False,
        },
    )
