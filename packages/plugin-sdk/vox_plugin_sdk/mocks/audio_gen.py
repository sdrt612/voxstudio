from __future__ import annotations

import io
import math
import random
import struct
import wave
from typing import Any

MAX_INT24 = (1 << 23) - 1


def _pack_int24_le(sample: int) -> bytes:
    clamped = max(-MAX_INT24 - 1, min(MAX_INT24, sample))
    return struct.pack("<i", clamped)[:3]


def _unpack_int24_le(raw: bytes) -> int:
    sign = b"\xff" if raw[2] & 0x80 else b"\x00"
    return struct.unpack("<i", raw + sign)[0]


def generate_pcm24_wav_bytes(
    duration_ms: int,
    freq_hz: float = 440.0,
    amplitude: float = 0.25,
    noise_level: float = 0.0,
    fade_ms: int = 10,
    sample_rate: int = 48000,
    channels: int = 1,
    seed: int = 42,
) -> bytes:
    """Generate a valid 48kHz/24-bit PCM WAV using Python stdlib only."""
    duration_ms = max(1, duration_ms)
    total_frames = int(round(sample_rate * duration_ms / 1000.0))
    fade_frames = min(int(round(sample_rate * fade_ms / 1000.0)), total_frames // 2)
    rng = random.Random(seed)
    two_pi_f = 2.0 * math.pi * freq_hz

    pcm = bytearray()
    for i in range(total_frames):
        t = i / sample_rate
        val = amplitude * math.sin(two_pi_f * t)
        if noise_level > 0.0:
            val += noise_level * rng.uniform(-1.0, 1.0)
        if fade_frames > 0:
            if i < fade_frames:
                val *= i / fade_frames
            elif i >= total_frames - fade_frames:
                val *= (total_frames - 1 - i) / fade_frames
        val = max(-0.999, min(0.999, val))
        encoded = _pack_int24_le(int(round(val * MAX_INT24)))
        for _ in range(channels):
            pcm.extend(encoded)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(3)  # 24-bit PCM
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(pcm))
    return buf.getvalue()


def inspect_wav_bytes(wav_bytes: bytes) -> dict[str, Any]:
    """Read WAV header metadata (sample rate, bit depth, channels, duration_ms)."""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sample_rate = wf.getframerate()
        nframes = wf.getnframes()
    duration_ms = int(round(nframes * 1000.0 / sample_rate)) if sample_rate > 0 else 0
    return {
        "channels": channels,
        "sample_rate": sample_rate,
        "bit_depth": sampwidth * 8,
        "num_frames": nframes,
        "duration_ms": duration_ms,
    }


def apply_simple_gain_wav(wav_bytes: bytes, gain_db: float = 0.0) -> bytes:
    """Apply linear gain to a 24-bit PCM WAV buffer without external DSP libs."""
    factor = math.pow(10.0, gain_db / 20.0)
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        sample_rate = wf.getframerate()
        frames = wf.readframes(wf.getnframes())

    if sampwidth != 3:
        return wav_bytes

    out = bytearray(len(frames))
    for i in range(0, len(frames), 3):
        sample = _unpack_int24_le(frames[i : i + 3])
        scaled = int(round(sample * factor))
        out[i : i + 3] = _pack_int24_le(scaled)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(3)
        wf.setframerate(sample_rate)
        wf.writeframes(bytes(out))
    return buf.getvalue()
