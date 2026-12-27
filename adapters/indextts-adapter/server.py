"""Standalone IndexTTS HTTP Adapter implementing VoxStudio TTSPlugin SPI.

Pure HTTP proxy: contains NO model weights, PyTorch, or GPU inference code.
Requires INDEXTTS_UPSTREAM_URL unless DRY_RUN=true is explicitly set.
Reads true duration/sample-rate from binary `audio/*` responses using soundfile/wave.
"""
from __future__ import annotations

import base64
import io
import os
import wave
from typing import Any

import httpx
import soundfile as sf
from fastapi import FastAPI, HTTPException

from vox_contracts import TTSRequest, TTSResponse
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes

app = FastAPI(title="VoxStudio IndexTTS HTTP Adapter", version="1.0.0")


def _is_dry_run() -> bool:
    return os.environ.get("DRY_RUN", "false").lower() in {"1", "true", "yes"}


def _get_upstream_url() -> str:
    return os.environ.get("INDEXTTS_UPSTREAM_URL", "").strip()


def probe_audio_metadata(raw_bytes: bytes, fallback_sr: int, fallback_dur_ms: int) -> tuple[int, int]:
    """Read true (duration_ms, sample_rate) from binary WAV/FLAC/OGG audio bytes."""
    try:
        info = sf.info(io.BytesIO(raw_bytes))
        return max(1, int(round(info.duration * 1000.0))), int(info.samplerate)
    except Exception:
        pass
    try:
        with wave.open(io.BytesIO(raw_bytes), "rb") as wf:
            frames = wf.getnframes()
            sr = wf.getframerate()
            if sr > 0:
                return max(1, int(round((frames / sr) * 1000.0))), int(sr)
    except Exception:
        pass
    return fallback_dur_ms, fallback_sr


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "adapter": "indextts-http",
        "dry_run": _is_dry_run(),
        "upstream_configured": bool(_get_upstream_url()),
    }


@app.post("/synthesize", response_model=TTSResponse)
async def synthesize(request: TTSRequest) -> TTSResponse:
    upstream_url = _get_upstream_url()
    if not upstream_url:
        if _is_dry_run():
            dur = request.target_duration_ms or max(500, len(request.text) * 180)
            wav = generate_pcm24_wav_bytes(duration_ms=dur, freq_hz=220.0, amplitude=0.22)
            return TTSResponse(
                audio_b64=base64.b64encode(wav).decode("ascii"),
                duration_ms=dur,
                sample_rate=48000,
                bit_depth=24,
                metadata={"adapter": "indextts-http", "dry_run": True},
            )
        raise HTTPException(
            status_code=503,
            detail=(
                "IndexTTS upstream URL not configured. Set INDEXTTS_UPSTREAM_URL, "
                "or explicitly enable DRY_RUN=true for local mock testing."
            ),
        )

    body = {
        "text": request.text,
        "pinyin_overrides": [p.model_dump() for p in request.pinyin_overrides],
        "reference_audio_url": request.reference_audio_url,
        "emotion": request.emotion_tag,
        "speed": request.speed_factor,
        "target_duration_ms": request.target_duration_ms,
        "sample_rate": request.sample_rate or 48000,
    }
    async with httpx.AsyncClient(timeout=120.0) as client:
        resp = await client.post(f"{upstream_url.rstrip('/')}/tts", json=body)
        if resp.status_code >= 400:
            raise HTTPException(status_code=resp.status_code, detail=resp.text)
        ct = resp.headers.get("content-type", "")
        if "audio/" in ct:
            real_dur_ms, real_sr = probe_audio_metadata(
                resp.content,
                fallback_sr=request.sample_rate or 48000,
                fallback_dur_ms=request.target_duration_ms or 1000,
            )
            return TTSResponse(
                audio_b64=base64.b64encode(resp.content).decode("ascii"),
                duration_ms=real_dur_ms,
                sample_rate=real_sr,
                bit_depth=24,
                metadata={"adapter": "indextts-http"},
            )
        data = resp.json()
        return TTSResponse(
            audio_url=data.get("audio_url"),
            audio_b64=data.get("audio_b64"),
            duration_ms=int(data.get("duration_ms", request.target_duration_ms or 1000)),
            sample_rate=int(data.get("sample_rate", 48000)),
            bit_depth=int(data.get("bit_depth", 24)),
            metadata={"adapter": "indextts-http"},
        )
