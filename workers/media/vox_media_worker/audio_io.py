from __future__ import annotations

import io
import math
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import pyloudnorm as pyln
import soundfile as sf
from scipy.signal import resample_poly

from vox_contracts import PeaksData


def _run_ffmpeg(args: list[str]) -> None:
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed ({proc.returncode}): {proc.stderr.strip()}")


def conform_to_master_wav(
    input_bytes: bytes,
    input_ext: str = ".wav",
    sample_rate: int = 48000,
) -> bytes:
    """Conform any ffmpeg-readable audio to 48kHz / 24-bit PCM WAV."""
    ext = input_ext if input_ext.startswith(".") else f".{input_ext}"
    with tempfile.TemporaryDirectory(prefix="vox_conform_") as tmpdir:
        src = Path(tmpdir) / f"input{ext}"
        dst = Path(tmpdir) / "master.wav"
        src.write_bytes(input_bytes)
        _run_ffmpeg(
            [
                "-i",
                str(src),
                "-ar",
                str(sample_rate),
                "-c:a",
                "pcm_s24le",
                str(dst),
            ]
        )
        return dst.read_bytes()


def transcode_preview_opus(master_wav_bytes: bytes, bitrate: str = "64k") -> bytes:
    """Transcode a master WAV into a lightweight Opus preview stream for browser playback."""
    with tempfile.TemporaryDirectory(prefix="vox_opus_") as tmpdir:
        src = Path(tmpdir) / "master.wav"
        dst = Path(tmpdir) / "preview.opus"
        src.write_bytes(master_wav_bytes)
        _run_ffmpeg(
            [
                "-i",
                str(src),
                "-c:a",
                "libopus",
                "-b:a",
                bitrate,
                "-vbr",
                "on",
                "-application",
                "audio",
                str(dst),
            ]
        )
        return dst.read_bytes()


def read_wav_float32(wav_bytes: bytes) -> tuple[np.ndarray, int]:
    """Read WAV bytes as float32 ndarray of shape (num_samples, num_channels)."""
    data, sr = sf.read(io.BytesIO(wav_bytes), dtype="float32", always_2d=True)
    return np.ascontiguousarray(data, dtype=np.float32), int(sr)


def write_wav_pcm24(audio: np.ndarray, sample_rate: int = 48000) -> bytes:
    """Encode float32 audio (N, C) or (N,) as 24-bit PCM WAV."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    arr = np.clip(arr, -1.0, 1.0)
    buf = io.BytesIO()
    sf.write(buf, arr, sample_rate, format="WAV", subtype="PCM_24")
    return buf.getvalue()


def resample_audio(audio: np.ndarray, orig_sr: int, target_sr: int) -> np.ndarray:
    """High-quality polyphase resampling preserving channel count."""
    if orig_sr == target_sr or audio.shape[0] == 0:
        return np.asarray(audio, dtype=np.float32)
    gcd = math.gcd(orig_sr, target_sr)
    up = target_sr // gcd
    down = orig_sr // gcd
    resampled = resample_poly(audio, up, down, axis=0)
    return np.ascontiguousarray(resampled, dtype=np.float32)


def measure_true_peak_dbtp(audio: np.ndarray) -> float:
    """Measure 4x oversampled True Peak in dBTP."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.size == 0:
        return -70.0
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.shape[0] < 8:
        peak = float(np.max(np.abs(arr)))
    else:
        oversampled = resample_poly(arr, 4, 1, axis=0)
        peak = float(np.max(np.abs(oversampled)))
    if peak <= 1e-12:
        return -70.0
    return round(float(20.0 * math.log10(peak)), 3)


def measure_loudness_and_true_peak(
    audio: np.ndarray,
    sample_rate: int = 48000,
) -> tuple[float, float]:
    """Measure integrated LUFS (ITU-R BS.1770-4) and 4x oversampled True Peak (dBTP)."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    true_peak = measure_true_peak_dbtp(arr)
    if arr.shape[0] == 0 or float(np.max(np.abs(arr))) <= 1e-7:
        return -70.0, true_peak

    min_samples = int(sample_rate * 0.45)
    meter_input = arr
    if arr.shape[0] < min_samples:
        pad = np.zeros((min_samples - arr.shape[0], arr.shape[1]), dtype=np.float32)
        meter_input = np.vstack([arr, pad])

    meter = pyln.Meter(sample_rate)
    lufs = float(meter.integrated_loudness(meter_input))
    if not math.isfinite(lufs):
        lufs = -70.0
    return round(lufs, 3), true_peak


def compute_peaks(
    audio: np.ndarray,
    sample_rate: int = 48000,
    samples_per_pixel: int = 512,
) -> PeaksData:
    """Generate lightweight min/max waveform envelope for instant Canvas rendering."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    num_samples, channels = arr.shape
    duration_ms = int(round(num_samples * 1000.0 / sample_rate)) if sample_rate > 0 else 0

    if num_samples == 0:
        return PeaksData(
            sample_rate=sample_rate,
            channels=min(2, max(1, channels)),
            samples_per_pixel=samples_per_pixel,
            duration_ms=0,
            min_peaks=[],
            max_peaks=[],
        )

    mono_min = np.min(arr, axis=1)
    mono_max = np.max(arr, axis=1)
    min_peaks: list[float] = []
    max_peaks: list[float] = []
    step = max(1, samples_per_pixel)
    for start in range(0, num_samples, step):
        end = min(num_samples, start + step)
        min_peaks.append(round(float(np.min(mono_min[start:end])), 4))
        max_peaks.append(round(float(np.max(mono_max[start:end])), 4))

    return PeaksData(
        sample_rate=sample_rate,
        channels=min(2, max(1, channels)),
        samples_per_pixel=step,
        duration_ms=duration_ms,
        min_peaks=min_peaks,
        max_peaks=max_peaks,
    )
