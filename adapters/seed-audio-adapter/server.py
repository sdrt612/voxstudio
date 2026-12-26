"""Standalone Volcengine Seed Audio 1.5 HTTP Adapter implementing VoxStudio TTSPlugin SPI.

Zero GPU / ML dependencies: forwards HTTP JSON requests to your licensed external API.
Run: uvicorn server:app --host 0.0.0.0 --port 8101
"""
from __future__ import annotations

import base64
import os
import uuid
from typing import Any

import httpx
from fastapi import FastAPI, HTTPException

from vox_contracts import TTSRequest, TTSResponse
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes

app = FastAPI(title="VoxStudio Seed Audio 1.5 Adapter", version="0.1.0")

SEED_AUDIO_API_URL = os.environ.get("SEED_AUDIO_API_URL", "https://openspeech.bytedance.com/api/v1/tts")
SEED_AUDIO_APP_ID = os.environ.get("SEED_AUDIO_APP_ID", "")
SEED_AUDIO_ACCESS_TOKEN = os.environ.get("SEED_AUDIO_ACCESS_TOKEN", "")
SEED_AUDIO_CLUSTER = os.environ.get("SEED_AUDIO_CLUSTER", "volcano_tts")
DRY_RUN = os.environ.get("DRY_RUN", "false").lower() in {"1", "true", "yes"}


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "adapter": "seed-audio-1.5",
        "dry_run": DRY_RUN,
        "configured": bool(SEED_AUDIO_APP_ID and SEED_AUDIO_ACCESS_TOKEN),
    }


@app.post("/synthesize", response_model=TTSResponse)
async def synthesize(request: TTSRequest) -> TTSResponse:
    if DRY_RUN or not (SEED_AUDIO_APP_ID and SEED_AUDIO_ACCESS_TOKEN):
        dur = request.target_duration_ms or max(500, len(request.text) * 180)
        wav = generate_pcm24_wav_bytes(duration_ms=dur, freq_hz=261.63, amplitude=0.22)
        return TTSResponse(
            audio_b64=base64.b64encode(wav).decode("ascii"),
            duration_ms=dur,
            sample_rate=48000,
            bit_depth=24,
            metadata={"adapter": "seed-audio-1.5", "dry_run": True},
        )

    payload = {
        "app": {"appid": SEED_AUDIO_APP_ID, "token": SEED_AUDIO_ACCESS_TOKEN, "cluster": SEED_AUDIO_CLUSTER},
        "user": {"uid": "voxstudio"},
        "audio": {
            "voice_type": request.voice_id or "zh_female_cancan_mars_bigtts",
            "encoding": "wav",
            "speed_ratio": request.speed_factor,
            "emotion": request.emotion_tag,
            "rate": request.sample_rate or 48000,
        },
        "request": {
            "reqid": uuid.uuid4().hex,
            "text": request.text,
            "operation": "query",
        },
    }
    headers = {"Authorization": f"Bearer;{SEED_AUDIO_ACCESS_TOKEN}", "Content-Type": "application/json"}
    async with httpx.AsyncClient(timeout=60.0) as client:
        resp = await client.post(SEED_AUDIO_API_URL, json=payload, headers=headers)
        if resp.status_code >= 400:
            raise HTTPException(status_code=resp.status_code, detail=resp.text)
        data = resp.json()

    audio_b64 = data.get("data")
    if not audio_b64:
        raise HTTPException(status_code=502, detail=f"Upstream returned no audio: {data}")
    return TTSResponse(
        audio_b64=audio_b64,
        duration_ms=int(data.get("addition", {}).get("duration", request.target_duration_ms or 1000)),
        sample_rate=request.sample_rate or 48000,
        bit_depth=24,
        metadata={"adapter": "seed-audio-1.5", "upstream_code": data.get("code")},
    )
