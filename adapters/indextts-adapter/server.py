"""Standalone IndexTTS HTTP Adapter implementing VoxStudio TTSPlugin SPI.

Pure HTTP proxy: contains NO model weights, PyTorch, or GPU inference code.
Run: INDEXTTS_UPSTREAM_URL=http://your-tts-host:9880 uvicorn server:app --port 8102
"""
from __future__ import annotations

import base64
import os
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException

from vox_contracts import TTSRequest, TTSResponse
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes

app = FastAPI(title="VoxStudio IndexTTS HTTP Adapter", version="0.1.0")

INDEXTTS_UPSTREAM_URL = os.environ.get("INDEXTTS_UPSTREAM_URL", "")
DRY_RUN = os.environ.get("DRY_RUN", "false").lower() in {"1", "true", "yes"}


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "adapter": "indextts-http",
        "dry_run": DRY_RUN,
        "upstream_configured": bool(INDEXTTS_UPSTREAM_URL),
    }


@app.post("/synthesize", response_model=TTSResponse)
async def synthesize(request: TTSRequest) -> TTSResponse:
    if DRY_RUN or not INDEXTTS_UPSTREAM_URL:
        dur = request.target_duration_ms or max(500, len(request.text) * 180)
        wav = generate_pcm24_wav_bytes(duration_ms=dur, freq_hz=220.0, amplitude=0.22)
        return TTSResponse(
            audio_b64=base64.b64encode(wav).decode("ascii"),
            duration_ms=dur,
            sample_rate=48000,
            bit_depth=24,
            metadata={"adapter": "indextts-http", "dry_run": True},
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
        resp = await client.post(f"{INDEXTTS_UPSTREAM_URL.rstrip('/')}/tts", json=body)
        if resp.status_code >= 400:
            raise HTTPException(status_code=resp.status_code, detail=resp.text)
        ct = resp.headers.get("content-type", "")
        if "audio/" in ct:
            return TTSResponse(
                audio_b64=base64.b64encode(resp.content).decode("ascii"),
                duration_ms=request.target_duration_ms or 1000,
                sample_rate=request.sample_rate or 48000,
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
