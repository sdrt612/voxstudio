from __future__ import annotations

import asyncio
import base64
import os
import shutil
import tempfile
import time
import wave
from pathlib import Path
from typing import Any, Literal

import httpx
from fastapi import FastAPI, Header, HTTPException, status
from pydantic import BaseModel, Field

OperationType = Literal["denoise", "super_resolution", "stem_separation"]

app = FastAPI(title="VoxStudio CPU Audio Process Adapter", version="0.1.0")

FFMPEG_BIN = os.getenv("FFMPEG_BIN") or shutil.which("ffmpeg") or "/usr/bin/ffmpeg"
AUDIO_PROCESS_TOKEN = os.getenv("AUDIO_PROCESS_TOKEN", "").strip()
MAX_CONCURRENCY = max(1, int(os.getenv("AUDIO_PROCESS_MAX_CONCURRENCY", "4")))
_SEMAPHORE = asyncio.Semaphore(MAX_CONCURRENCY)
_SOXR_AVAILABLE: bool | None = None


class AudioProcessRequestBody(BaseModel):
    operation: OperationType
    audio_url: str | None = None
    audio_b64: str | None = None
    target_sample_rate: int = Field(default=48000, ge=8000, le=192000)
    params: dict[str, Any] = Field(default_factory=dict)


class AudioProcessResponseBody(BaseModel):
    operation: OperationType
    output_audio_url: str | None = None
    output_audio_b64: str | None = None
    stems_b64: dict[str, str] = Field(default_factory=dict)
    stems_url: dict[str, str] = Field(default_factory=dict)
    sample_rate: int = 48000
    bit_depth: int = 24
    metadata: dict[str, Any] = Field(default_factory=dict)


def _clamp(value: Any, default: float, low: float, high: float) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, num))


def _verify_auth(authorization: str | None) -> None:
    if not AUDIO_PROCESS_TOKEN:
        return
    if not authorization:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing Authorization header",
        )
    parts = authorization.strip().split(" ", 1)
    token = parts[1].strip() if len(parts) == 2 and parts[0].lower() == "bearer" else authorization.strip()
    if token != AUDIO_PROCESS_TOKEN:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid bearer token",
        )


async def _run_ffmpeg(args: list[str], timeout_s: float = 120.0) -> tuple[str, str]:
    proc = await asyncio.create_subprocess_exec(
        FFMPEG_BIN,
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
    except TimeoutError as exc:
        proc.kill()
        await proc.wait()
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail=f"FFmpeg processing timed out after {timeout_s}s",
        ) from exc

    stdout = stdout_b.decode("utf-8", errors="replace").strip()
    stderr = stderr_b.decode("utf-8", errors="replace").strip()
    if proc.returncode != 0:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"FFmpeg failed (code {proc.returncode}): {stderr[-400:]}",
        )
    return stdout, stderr


async def _check_soxr() -> bool:
    global _SOXR_AVAILABLE
    if _SOXR_AVAILABLE is not None:
        return _SOXR_AVAILABLE
    try:
        stdout, stderr = await _run_ffmpeg(["-hide_banner", "-h", "filter=aresample"], timeout_s=10.0)
        _SOXR_AVAILABLE = "soxr" in (stdout + "\n" + stderr).lower()
    except Exception:
        _SOXR_AVAILABLE = False
    return _SOXR_AVAILABLE


async def _load_audio_bytes(payload: AudioProcessRequestBody) -> bytes:
    if payload.audio_b64:
        raw = payload.audio_b64.strip()
        if raw.startswith("data:") and "," in raw:
            raw = raw.split(",", 1)[1]
        try:
            data = base64.b64decode(raw)
        except Exception as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Invalid audio_b64 payload: {exc}",
            ) from exc
        if not data:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Empty audio_b64 payload")
        return data

    if payload.audio_url:
        try:
            async with httpx.AsyncClient(timeout=60.0, follow_redirects=True) as client:
                resp = await client.get(payload.audio_url)
                resp.raise_for_status()
                data = resp.content
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Failed to download audio_url: {exc}",
            ) from exc
        if not data:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Downloaded audio is empty")
        return data

    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Either audio_b64 or audio_url is required",
    )


def _guess_input_suffix(data: bytes) -> str:
    if data[:4] == b"RIFF":
        return ".wav"
    if data[:4] == b"OggS":
        return ".ogg"
    if data[:4] == b"fLaC":
        return ".flac"
    if data[:3] == b"ID3" or (len(data) >= 2 and data[0] == 0xFF and (data[1] & 0xE0) == 0xE0):
        return ".mp3"
    return ".bin"


def _probe_wav_channels(path: Path) -> int:
    try:
        with wave.open(str(path), "rb") as wf:
            return wf.getnchannels()
    except Exception:
        return 0


@app.get("/health")
async def health() -> dict[str, Any]:
    try:
        stdout, stderr = await _run_ffmpeg(["-version"], timeout_s=5.0)
    except Exception as exc:
        return {"status": "error", "adapter": "cpu-audio-process", "error": str(exc)}
    first_line = (stdout or stderr).splitlines()[0] if (stdout or stderr) else "unknown"
    soxr_ok = await _check_soxr()
    return {
        "status": "ok",
        "adapter": "cpu-audio-process",
        "engine": "ffmpeg",
        "ffmpeg_bin": FFMPEG_BIN,
        "ffmpeg_version": first_line,
        "soxr_resampler": soxr_ok,
        "operations": ["denoise", "super_resolution", "stem_separation"],
        "max_concurrency": MAX_CONCURRENCY,
    }


@app.post("/process", response_model=AudioProcessResponseBody)
async def process_audio(
    payload: AudioProcessRequestBody,
    authorization: str | None = Header(default=None),
) -> AudioProcessResponseBody:
    _verify_auth(authorization)
    t0 = time.perf_counter()
    input_bytes = await _load_audio_bytes(payload)
    target_sr = payload.target_sample_rate
    params = payload.params or {}

    async with _SEMAPHORE:
        with tempfile.TemporaryDirectory(prefix="vox_ap_") as tmp_dir:
            tmp = Path(tmp_dir)
            in_path = tmp / f"input{_guess_input_suffix(input_bytes)}"
            in_path.write_bytes(input_bytes)
            out_path = tmp / "output.wav"

            stems_b64: dict[str, str] = {}
            filter_desc = ""

            if payload.operation == "denoise":
                hp = _clamp(params.get("highpass_hz"), 75.0, 20.0, 200.0)
                nf = _clamp(params.get("noise_floor_db"), -25.0, -60.0, -10.0)
                filter_desc = f"highpass=f={hp:.1f},afftdn=nf={nf:.1f}:tn=1,alimiter=limit=0.95"
                await _run_ffmpeg(
                    [
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-i",
                        str(in_path),
                        "-af",
                        filter_desc,
                        "-ar",
                        str(target_sr),
                        "-c:a",
                        "pcm_s24le",
                        str(out_path),
                    ]
                )
            elif payload.operation == "super_resolution":
                hp = _clamp(params.get("highpass_hz"), 70.0, 20.0, 200.0)
                nf = _clamp(params.get("noise_floor_db"), -28.0, -60.0, -10.0)
                presence = _clamp(params.get("presence_db"), 2.0, -6.0, 8.0)
                air = _clamp(params.get("air_db"), 1.5, -6.0, 8.0)
                use_soxr = await _check_soxr()
                resample_filter = (
                    f"aresample={target_sr}:resampler=soxr" if use_soxr else f"aresample={target_sr}"
                )
                filter_desc = (
                    f"highpass=f={hp:.1f},"
                    f"afftdn=nf={nf:.1f}:tn=1,"
                    f"equalizer=f=3200:t=q:w=1.2:g={presence:.1f},"
                    f"equalizer=f=9500:t=q:w=1.0:g={air:.1f},"
                    f"acompressor=threshold=-18dB:ratio=2.5:attack=10:release=120,"
                    f"{resample_filter},"
                    f"alimiter=limit=0.95"
                )
                await _run_ffmpeg(
                    [
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-i",
                        str(in_path),
                        "-af",
                        filter_desc,
                        "-ar",
                        str(target_sr),
                        "-c:a",
                        "pcm_s24le",
                        str(out_path),
                    ]
                )
            else:
                # Lightweight pure-CPU mid-side & vocal-band separation
                stereo_in = tmp / "stereo_in.wav"
                await _run_ffmpeg(
                    [
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-i",
                        str(in_path),
                        "-af",
                        "aformat=channel_layouts=stereo",
                        "-ar",
                        str(target_sr),
                        "-c:a",
                        "pcm_s24le",
                        str(stereo_in),
                    ]
                )
                is_mono_source = _probe_wav_channels(in_path) == 1
                vocals_path = tmp / "vocals.wav"
                acc_path = tmp / "accompaniment.wav"

                vocal_filter = (
                    "pan=mono|c0=0.5*c0+0.5*c1,"
                    "highpass=f=120,lowpass=f=8500,afftdn=nf=-30,"
                    "pan=stereo|c0=c0|c1=c0,"
                    "alimiter=limit=0.95"
                )
                if is_mono_source:
                    # Pure mono input has zero L-R side difference; extract non-vocal low-band residual.
                    acc_filter = "highpass=f=30,lowpass=f=160,volume=0.8,alimiter=limit=0.95"
                else:
                    acc_filter = (
                        "pan=stereo|c0=0.5*c0-0.5*c1|c1=0.5*c1-0.5*c0,"
                        "alimiter=limit=0.95"
                    )
                filter_desc = f"vocals=[{vocal_filter}]; accompaniment=[{acc_filter}]"

                await _run_ffmpeg(
                    [
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-i",
                        str(stereo_in),
                        "-af",
                        vocal_filter,
                        "-ar",
                        str(target_sr),
                        "-c:a",
                        "pcm_s24le",
                        str(vocals_path),
                    ]
                )
                await _run_ffmpeg(
                    [
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-i",
                        str(stereo_in),
                        "-af",
                        acc_filter,
                        "-ar",
                        str(target_sr),
                        "-c:a",
                        "pcm_s24le",
                        str(acc_path),
                    ]
                )
                vocals_bytes = vocals_path.read_bytes()
                acc_bytes = acc_path.read_bytes()
                out_path.write_bytes(vocals_bytes)
                stems_b64 = {
                    "vocals": base64.b64encode(vocals_bytes).decode("ascii"),
                    "accompaniment": base64.b64encode(acc_bytes).decode("ascii"),
                }

            output_bytes = out_path.read_bytes()
            processing_ms = round((time.perf_counter() - t0) * 1000.0, 2)

            return AudioProcessResponseBody(
                operation=payload.operation,
                output_audio_b64=base64.b64encode(output_bytes).decode("ascii"),
                stems_b64=stems_b64,
                sample_rate=target_sr,
                bit_depth=24,
                metadata={
                    "adapter": "cpu-audio-process",
                    "engine": "ffmpeg",
                    "filter": filter_desc,
                    "input_bytes": len(input_bytes),
                    "output_bytes": len(output_bytes),
                    "processing_ms": processing_ms,
                },
            )
