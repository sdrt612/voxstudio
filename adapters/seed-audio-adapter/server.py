"""Standalone Volcengine Seed Audio 1.5 HTTP Adapter implementing VoxStudio TTSPlugin SPI.

Zero GPU / ML dependencies: forwards HTTP JSON requests to your licensed external API.
Requires SEED_AUDIO_APP_ID and SEED_AUDIO_ACCESS_TOKEN unless DRY_RUN=true is explicitly set.
Supports SSML phoneme mapping for `pinyin_overrides` and reference voice pass-through.
"""
from __future__ import annotations

import base64
import os
import uuid
from typing import Any
from xml.sax.saxutils import escape

import httpx
from fastapi import FastAPI, HTTPException

from vox_contracts import PinyinOverride, TTSRequest, TTSResponse
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes

app = FastAPI(title="VoxStudio Seed Audio 1.5 Adapter", version="1.0.0")

SEED_AUDIO_API_URL = os.environ.get("SEED_AUDIO_API_URL", "https://openspeech.bytedance.com/api/v1/tts")
SEED_AUDIO_CLUSTER = os.environ.get("SEED_AUDIO_CLUSTER", "volcano_tts")


def _is_dry_run() -> bool:
    return os.environ.get("DRY_RUN", "false").lower() in {"1", "true", "yes"}


def _get_creds() -> tuple[str, str]:
    return (
        os.environ.get("SEED_AUDIO_APP_ID", "").strip(),
        os.environ.get("SEED_AUDIO_ACCESS_TOKEN", "").strip(),
    )


def build_ssml_with_pinyin(text: str, overrides: list[PinyinOverride]) -> tuple[str, str]:
    """Convert VoxStudio pinyin_overrides into Volcengine SSML `<phoneme>` markup."""
    if not overrides:
        return text, "plain"

    # Sort descending by char_index so spliced `<phoneme>` tags never shift earlier offsets.
    ordered = sorted(overrides, key=lambda o: o.char_index, reverse=True)
    result = text
    applied = False
    for ov in ordered:
        token = ov.text
        if not token:
            continue
        idx = ov.char_index
        ph = escape(ov.pinyin)
        if 0 <= idx < len(result) and result.startswith(token, idx):
            tag = f'<phoneme alphabet="py" ph="{ph}">{escape(token)}</phoneme>'
            result = result[:idx] + tag + result[idx + len(token) :]
            applied = True
        elif token in result:
            tag = f'<phoneme alphabet="py" ph="{ph}">{escape(token)}</phoneme>'
            result = result.replace(token, tag, 1)
            applied = True

    if not applied:
        return text, "plain"
    # Escape any literal text outside our inserted phoneme tags isn't needed if no special chars;
    # keep valid SSML wrapping cleanly.
    return f"<speak>{result}</speak>", "ssml"


@app.get("/health")
async def health() -> dict[str, Any]:
    app_id, token = _get_creds()
    return {
        "status": "ok",
        "adapter": "seed-audio-1.5",
        "dry_run": _is_dry_run(),
        "configured": bool(app_id and token),
    }


@app.post("/synthesize", response_model=TTSResponse)
async def synthesize(request: TTSRequest) -> TTSResponse:
    app_id, token = _get_creds()
    dry_run = _is_dry_run()

    if not (app_id and token):
        if dry_run:
            dur = request.target_duration_ms or max(500, len(request.text) * 180)
            wav = generate_pcm24_wav_bytes(duration_ms=dur, freq_hz=261.63, amplitude=0.22)
            text_out, text_type = build_ssml_with_pinyin(request.text, request.pinyin_overrides)
            return TTSResponse(
                audio_b64=base64.b64encode(wav).decode("ascii"),
                duration_ms=dur,
                sample_rate=48000,
                bit_depth=24,
                metadata={
                    "adapter": "seed-audio-1.5",
                    "dry_run": True,
                    "text_type": text_type,
                    "formatted_text": text_out,
                },
            )
        raise HTTPException(
            status_code=503,
            detail=(
                "Seed Audio credentials not configured. Set SEED_AUDIO_APP_ID and "
                "SEED_AUDIO_ACCESS_TOKEN, or explicitly enable DRY_RUN=true for local mock testing."
            ),
        )

    formatted_text, text_type = build_ssml_with_pinyin(request.text, request.pinyin_overrides)
    audio_cfg: dict[str, Any] = {
        "voice_type": request.voice_id or "zh_female_cancan_mars_bigtts",
        "encoding": "wav",
        "speed_ratio": request.speed_factor,
        "emotion": request.emotion_tag,
        "rate": request.sample_rate or 48000,
    }
    if request.reference_audio_url:
        audio_cfg["reference_audio_url"] = request.reference_audio_url

    payload = {
        "app": {"appid": app_id, "token": token, "cluster": SEED_AUDIO_CLUSTER},
        "user": {"uid": "voxstudio"},
        "audio": audio_cfg,
        "request": {
            "reqid": uuid.uuid4().hex,
            "text": formatted_text,
            "text_type": text_type,
            "operation": "query",
        },
    }
    headers = {"Authorization": f"Bearer;{token}", "Content-Type": "application/json"}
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
        metadata={"adapter": "seed-audio-1.5", "upstream_code": data.get("code"), "text_type": text_type},
    )
