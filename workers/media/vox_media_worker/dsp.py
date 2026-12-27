from __future__ import annotations

import functools
import io
import math
import multiprocessing
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy import signal
from pedalboard import (
    Chorus,
    Compressor,
    Convolution,
    Delay,
    Gain,
    HighpassFilter,
    Limiter,
    LowpassFilter,
    Pedalboard,
    Reverb,
)

from vox_contracts import (
    LOUDNESS_TARGETS,
    AutoDuckingConfig,
    EffectChainNode,
    EffectTier,
    LoudnessPreset,
    PanEnvelopePoint,
    VolumeEnvelopePoint,
)

from .audio_io import measure_loudness_and_true_peak, measure_true_peak_dbtp

_IR_CACHE_DIR = Path(tempfile.gettempdir()) / "voxstudio_ir_cache"


def _snap_zero_crossing_start(mono: np.ndarray, window: int) -> int:
    limit = min(window, mono.shape[0])
    if limit <= 1:
        return 0
    for idx in range(limit - 1):
        if mono[idx] == 0.0 or (mono[idx] < 0.0 <= mono[idx + 1]) or (mono[idx] > 0.0 >= mono[idx + 1]):
            return idx
    return 0


def _snap_zero_crossing_end(mono: np.ndarray, window: int) -> int:
    n = mono.shape[0]
    start = max(0, n - window)
    for idx in range(n - 1, start, -1):
        if mono[idx] == 0.0 or (mono[idx - 1] < 0.0 <= mono[idx]) or (mono[idx - 1] > 0.0 >= mono[idx]):
            return idx
    return n - 1


def _fade_ramp(span: int, curve: str, is_out: bool) -> np.ndarray:
    t = np.linspace(0.0, 1.0, max(2, span), dtype=np.float32)
    if curve == "linear":
        return (1.0 - t) if is_out else t
    if curve == "exponential":
        return ((1.0 - t) ** 2.2) if is_out else (t ** 2.2)
    # Default raised-cosine S-curve
    return (0.5 * (1.0 + np.cos(np.pi * t))) if is_out else (0.5 * (1.0 - np.cos(np.pi * t)))


def apply_zero_crossing_fades(
    audio: np.ndarray,
    sample_rate: int,
    fade_in_ms: int = 10,
    fade_out_ms: int = 10,
    min_splice_ms: int = 5,
    enforce_min: bool = True,
    fade_in_curve: str = "s_curve",
    fade_out_curve: str = "s_curve",
) -> np.ndarray:
    """Apply zero-crossing-aligned micro fade-in and fade-out with selectable curve shapes."""
    out = np.array(audio, dtype=np.float32, copy=True)
    if out.ndim == 1:
        out = out[:, None]
    n = out.shape[0]
    if n <= 2:
        return out

    eff_in_ms = max(min_splice_ms, fade_in_ms) if (enforce_min and fade_in_ms > 0) else max(0, fade_in_ms)
    eff_out_ms = max(min_splice_ms, fade_out_ms) if (enforce_min and fade_out_ms > 0) else max(0, fade_out_ms)

    snap_win = min(int(sample_rate * 0.002), max(1, n // 4))
    mono = np.mean(out, axis=1)

    if eff_in_ms > 0:
        in_len = min(int(round(sample_rate * eff_in_ms / 1000.0)), n // 2)
        if in_len > 1:
            zc_start = _snap_zero_crossing_start(mono, snap_win)
            if zc_start > 0:
                out[:zc_start, :] = 0.0
            fade_end = min(n, zc_start + in_len)
            span = max(2, fade_end - zc_start)
            ramp = _fade_ramp(span, fade_in_curve, is_out=False)
            out[zc_start:fade_end, :] *= ramp[:, None]
            out[0, :] = 0.0

    if eff_out_ms > 0:
        out_len = min(int(round(sample_rate * eff_out_ms / 1000.0)), n // 2)
        if out_len > 1:
            zc_end = _snap_zero_crossing_end(mono, snap_win)
            if zc_end < n - 1:
                out[zc_end + 1 :, :] = 0.0
            fade_start = max(0, zc_end - out_len + 1)
            span = max(2, zc_end - fade_start + 1)
            ramp = _fade_ramp(span, fade_out_curve, is_out=True)
            out[fade_start : zc_end + 1, :] *= ramp[:, None]
            out[-1, :] = 0.0

    return out


def apply_volume_envelope(
    audio: np.ndarray,
    sample_rate: int,
    points: list[VolumeEnvelopePoint],
) -> np.ndarray:
    """Apply piecewise linear dB gain envelope."""
    if not points or audio.shape[0] == 0:
        return np.asarray(audio, dtype=np.float32)

    out = np.array(audio, dtype=np.float32, copy=True)
    if out.ndim == 1:
        out = out[:, None]
    n = out.shape[0]

    sorted_pts = sorted(points, key=lambda p: p.offset_ms)
    xs = np.array([int(round(p.offset_ms * sample_rate / 1000.0)) for p in sorted_pts], dtype=np.float32)
    ys = np.array([float(p.gain_db) for p in sorted_pts], dtype=np.float32)
    sample_idx = np.arange(n, dtype=np.float32)
    gain_db = np.interp(sample_idx, xs, ys)
    gain_lin = np.power(10.0, gain_db / 20.0).astype(np.float32)
    out *= gain_lin[:, None]
    return out


def apply_stereo_pan(
    audio: np.ndarray,
    sample_rate: int,
    pan: float = 0.0,
    pan_envelope: list[PanEnvelopePoint] | None = None,
) -> np.ndarray:
    """Apply W3C Web Audio equal-power stereo panning with optional automation envelope."""
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        arr = np.repeat(arr[:, None], 2, axis=1)
    elif arr.shape[1] == 1:
        arr = np.repeat(arr, 2, axis=1)
    n = arr.shape[0]
    if n == 0 or (abs(pan) < 1e-5 and not pan_envelope):
        return arr

    if pan_envelope:
        sorted_pts = sorted(pan_envelope, key=lambda p: p.offset_ms)
        xs = np.array([int(round(p.offset_ms * sample_rate / 1000.0)) for p in sorted_pts], dtype=np.float32)
        ys = np.array([float(p.pan) for p in sorted_pts], dtype=np.float32)
        sample_idx = np.arange(n, dtype=np.float32)
        p = np.clip(float(pan) + np.interp(sample_idx, xs, ys), -1.0, 1.0).astype(np.float32)
    else:
        p = np.full(n, float(max(-1.0, min(1.0, pan))), dtype=np.float32)

    left = arr[:, 0]
    right = arr[:, 1]
    out = np.empty_like(arr, dtype=np.float32)

    neg = p <= 0.0
    if np.any(neg):
        x_neg = (p[neg] + 1.0) * (np.pi / 2.0)
        g_l = np.cos(x_neg)
        g_r = np.sin(x_neg)
        out[neg, 0] = left[neg] + right[neg] * g_l
        out[neg, 1] = right[neg] * g_r

    pos = ~neg
    if np.any(pos):
        x_pos = p[pos] * (np.pi / 2.0)
        g_l = np.cos(x_pos)
        g_r = np.sin(x_pos)
        out[pos, 0] = left[pos] * g_l
        out[pos, 1] = right[pos] + left[pos] * g_r

    return np.ascontiguousarray(out, dtype=np.float32)


def _build_atempo_chain(rate: float) -> str:
    r = max(0.25, min(4.0, float(rate)))
    stages: list[float] = []
    while r > 2.0:
        stages.append(2.0)
        r /= 2.0
    while r < 0.5:
        stages.append(0.5)
        r /= 0.5
    stages.append(r)
    return ",".join(f"atempo={s:.6f}" for s in stages)


def apply_rate_stretch(
    audio: np.ndarray,
    sample_rate: int,
    playback_rate: float,
) -> np.ndarray:
    """Pitch-preserving time stretch via FFmpeg `atempo` (falls back to polyphase resample)."""
    rate = float(max(0.5, min(2.0, playback_rate)))
    arr = np.asarray(audio, dtype=np.float32)
    if arr.shape[0] == 0 or abs(rate - 1.0) <= 1e-3:
        return arr

    if arr.ndim == 1:
        arr = arr[:, None]
    channels = arr.shape[1]
    atempo_filter = _build_atempo_chain(rate)

    try:
        in_buf = io.BytesIO()
        sf.write(in_buf, arr, sample_rate, format="WAV", subtype="FLOAT")
        proc = subprocess.run(
            [
                "ffmpeg",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                "pipe:0",
                "-filter:a",
                atempo_filter,
                "-f",
                "wav",
                "-acodec",
                "pcm_f32le",
                "pipe:1",
            ],
            input=in_buf.getvalue(),
            capture_output=True,
            timeout=60,
            check=True,
        )
        stretched, _ = sf.read(io.BytesIO(proc.stdout), dtype="float32", always_2d=True)
        if stretched.shape[0] > 0:
            if stretched.shape[1] != channels:
                stretched = np.repeat(stretched[:, :1], channels, axis=1)
            return np.ascontiguousarray(stretched, dtype=np.float32)
    except Exception:
        pass

    target_len = max(1, int(round(arr.shape[0] / rate)))
    resampled = signal.resample_poly(arr, up=target_len, down=max(1, arr.shape[0]), axis=0)
    return np.ascontiguousarray(resampled, dtype=np.float32)


_SCENE_IR_SPECS: dict[str, dict[str, float]] = {
    "phone": {"duration_s": 0.06, "decay": 35.0, "seed": 11, "hp": 320.0, "lp": 3400.0, "mix": 0.55},
    "walkie_talkie": {"duration_s": 0.08, "decay": 28.0, "seed": 12, "hp": 520.0, "lp": 2800.0, "mix": 0.65},
    "car": {"duration_s": 0.14, "decay": 18.0, "seed": 13, "hp": 80.0, "lp": 9500.0, "mix": 0.35},
    "hall": {"duration_s": 1.10, "decay": 3.5, "seed": 14, "hp": 120.0, "lp": 12000.0, "mix": 0.45},
    "behind_wall": {"duration_s": 0.22, "decay": 14.0, "seed": 15, "hp": 50.0, "lp": 900.0, "mix": 0.60},
    "memory_echo": {"duration_s": 0.85, "decay": 4.8, "seed": 16, "hp": 180.0, "lp": 6500.0, "mix": 0.50},
}


def synthesize_scene_ir_wav(preset_name: str, sample_rate: int = 48000) -> bytes:
    """Deterministically generate a stereo WAV impulse response for a built-in scene preset."""
    spec = _SCENE_IR_SPECS.get(preset_name, _SCENE_IR_SPECS["hall"])
    n = max(64, int(round(spec["duration_s"] * sample_rate)))
    rng = np.random.default_rng(int(spec["seed"]))
    t = np.linspace(0.0, spec["duration_s"], n, dtype=np.float32)
    env = np.exp(-spec["decay"] * t).astype(np.float32)
    ir = rng.normal(0.0, 0.25, size=(n, 2)).astype(np.float32) * env[:, None]
    ir[0, :] = 1.0  # Direct impulse peak
    if preset_name == "memory_echo":
        for tap_s, gain in ((0.18, 0.45), (0.36, 0.28), (0.54, 0.16)):
            idx = int(round(tap_s * sample_rate))
            if idx < n:
                ir[idx, 0] += gain
                ir[idx, 1] += gain * 0.9
    buf = io.BytesIO()
    sf.write(buf, np.clip(ir, -1.0, 1.0), sample_rate, format="WAV", subtype="FLOAT")
    return buf.getvalue()


@functools.lru_cache(maxsize=16)
def _get_scene_ir_path(preset_name: str, sample_rate: int) -> str:
    _IR_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    path = _IR_CACHE_DIR / f"{preset_name}_{sample_rate}.wav"
    if not path.exists():
        path.write_bytes(synthesize_scene_ir_wav(preset_name, sample_rate))
    return str(path)


def _run_pedalboard_sync(audio: np.ndarray, sample_rate: int, node_dict: dict) -> np.ndarray:
    node = EffectChainNode.model_validate(node_dict)
    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.shape[0] == 0:
        return arr

    params = node.parameters
    plugins = []

    if node.tier == EffectTier.WEB_IR_PRESET:
        preset = node.effect_name if node.effect_name in _SCENE_IR_SPECS else "hall"
        spec = _SCENE_IR_SPECS[preset]
        ir_path = _get_scene_ir_path(preset, sample_rate)
        wet = float(params.get("wet_dry_mix", spec["mix"]))
        low_cut = float(params.get("low_cut_hz", spec["hp"]))
        high_cut = float(params.get("high_cut_hz", spec["lp"]))
        gain_db = float(params.get("gain_db", 0.0))
        plugins.extend(
            [
                HighpassFilter(cutoff_frequency_hz=low_cut),
                LowpassFilter(cutoff_frequency_hz=high_cut),
                Convolution(ir_path, mix=max(0.0, min(1.0, wet))),
                Gain(gain_db=gain_db),
            ]
        )
    elif node.tier == EffectTier.BUILTIN_DSP:
        if "low_cut_hz" in params:
            plugins.append(HighpassFilter(cutoff_frequency_hz=float(params["low_cut_hz"])))
        if "high_cut_hz" in params:
            plugins.append(LowpassFilter(cutoff_frequency_hz=float(params["high_cut_hz"])))
        if params.get("compressor_enabled", False) or "threshold_db" in params:
            plugins.append(
                Compressor(
                    threshold_db=float(params.get("threshold_db", -18.0)),
                    ratio=float(params.get("ratio", 3.0)),
                    attack_ms=float(params.get("attack_ms", 10.0)),
                    release_ms=float(params.get("release_ms", 100.0)),
                )
            )
        if "reverb_room_size" in params or "wet_dry_mix" in params:
            wet = float(params.get("wet_dry_mix", 0.25))
            plugins.append(
                Reverb(
                    room_size=float(params.get("reverb_room_size", 0.4)),
                    wet_level=max(0.0, min(1.0, wet)),
                    dry_level=max(0.0, min(1.0, 1.0 - wet * 0.5)),
                )
            )
        if "delay_seconds" in params:
            plugins.append(
                Delay(
                    delay_seconds=float(params["delay_seconds"]),
                    feedback=float(params.get("delay_feedback", 0.25)),
                    mix=float(params.get("delay_mix", 0.3)),
                )
            )
        if params.get("chorus_enabled", False):
            plugins.append(Chorus())
        if "gain_db" in params:
            plugins.append(Gain(gain_db=float(params["gain_db"])))
        if "limiter_threshold_db" in params:
            plugins.append(Limiter(threshold_db=float(params["limiter_threshold_db"])))
    else:
        return arr

    if not plugins:
        return arr

    board = Pedalboard(plugins)
    # Pedalboard expects shape (channels, samples)
    processed = board(np.ascontiguousarray(arr.T, dtype=np.float32), sample_rate)
    return np.ascontiguousarray(processed.T, dtype=np.float32)


def _subprocess_worker(conn, audio: np.ndarray, sample_rate: int, node_dict: dict) -> None:
    try:
        conn.send(("ok", _run_pedalboard_sync(audio, sample_rate, node_dict)))
    except Exception as exc:
        conn.send(("err", str(exc)))
    finally:
        conn.close()


def process_pedalboard_node(
    audio: np.ndarray,
    sample_rate: int,
    node: EffectChainNode,
    isolated: bool = False,
) -> np.ndarray:
    """Process audio through Spotify Pedalboard, optionally isolated in a spawned subprocess."""
    if node.bypass:
        return np.asarray(audio, dtype=np.float32)
    node_dict = node.model_dump(mode="json")
    if not isolated:
        return _run_pedalboard_sync(audio, sample_rate, node_dict)

    ctx = multiprocessing.get_context("spawn")
    parent_conn, child_conn = ctx.Pipe(duplex=False)
    proc = ctx.Process(target=_subprocess_worker, args=(child_conn, audio, sample_rate, node_dict))
    proc.start()
    child_conn.close()
    status, payload = parent_conn.recv()
    proc.join(timeout=30)
    if proc.exitcode != 0 or status != "ok":
        raise RuntimeError(f"Isolated DSP worker failed: {payload}")
    return payload


def compute_lookahead_ducking_gain(
    trigger_audio: np.ndarray,
    sample_rate: int,
    config: AutoDuckingConfig,
) -> np.ndarray:
    """Compute per-sample linear gain multiplier implementing lookahead BGM auto-ducking."""
    arr = np.asarray(trigger_audio, dtype=np.float32)
    if arr.ndim == 1:
        arr = arr[:, None]
    n = arr.shape[0]
    if n == 0 or not config.enabled:
        return np.ones(n, dtype=np.float32)

    mono = np.mean(arr, axis=1)
    hop = max(1, int(round(sample_rate * 0.01)))  # 10ms analysis frame
    num_frames = int(math.ceil(n / hop))
    padded_len = num_frames * hop
    padded = np.zeros(padded_len, dtype=np.float32)
    padded[:n] = mono
    rms = np.sqrt(np.mean(padded.reshape(num_frames, hop) ** 2, axis=1) + 1e-12)
    threshold_lin = math.pow(10.0, -40.0 / 20.0)
    raw_active = (rms >= threshold_lin).astype(np.float32)

    # Shift speech activity EARLIER by lookahead_ms frames so BGM ducks before speech begins.
    lookahead_frames = max(0, int(round(config.lookahead_ms / 10.0)))
    if lookahead_frames > 0:
        shifted = np.zeros_like(raw_active)
        if lookahead_frames < num_frames:
            shifted[:-lookahead_frames] = raw_active[lookahead_frames:]
        # Use max(raw_active, shifted) so ducking both anticipates speech AND stays down during it.
        target = np.maximum(raw_active, shifted)
    else:
        target = raw_active

    frame_dt_ms = 10.0
    attack_coeff = math.exp(-frame_dt_ms / max(1.0, float(config.attack_ms)))
    release_coeff = math.exp(-frame_dt_ms / max(1.0, float(config.release_ms)))

    env_frames = np.zeros(num_frames, dtype=np.float32)
    state = 0.0
    for i in range(num_frames):
        t = float(target[i])
        coeff = attack_coeff if t > state else release_coeff
        state = coeff * state + (1.0 - coeff) * t
        env_frames[i] = state

    # Upsample frame envelope smoothly to per-sample gain curve.
    frame_centers = (np.arange(num_frames, dtype=np.float32) + 0.5) * hop
    sample_idx = np.arange(n, dtype=np.float32)
    env_samples = np.interp(sample_idx, frame_centers, env_frames)
    gain_db = env_samples * float(config.duck_db)
    return np.power(10.0, gain_db / 20.0).astype(np.float32)


def normalize_loudness_broadcast(
    audio: np.ndarray,
    sample_rate: int,
    preset: LoudnessPreset,
) -> tuple[np.ndarray, float, float]:
    """Iteratively normalize master audio to broadcast LUFS and enforce True Peak ceiling."""
    arr = np.array(audio, dtype=np.float32, copy=True)
    if arr.ndim == 1:
        arr = arr[:, None]
    if arr.shape[0] == 0 or float(np.max(np.abs(arr))) <= 1e-7:
        return arr, -70.0, measure_true_peak_dbtp(arr)

    targets = LOUDNESS_TARGETS[preset]
    target_lufs = float(targets["lufs"])
    max_tp = float(targets["true_peak_dbtp"])
    thresh_lin = float(math.pow(10.0, (max_tp - 0.15) / 20.0))

    def _apply_zero_makeup_limiter(sig: np.ndarray) -> np.ndarray:
        """Transparent soft-knee peak limiter with ZERO automatic makeup gain."""
        peak = np.max(np.abs(sig), axis=1)
        over = peak > thresh_lin
        if not np.any(over):
            return sig
        gain = np.ones_like(peak, dtype=np.float32)
        gain[over] = thresh_lin / np.maximum(peak[over], 1e-12)
        # Smooth release (100ms) so limiting stays transparent without zipper noise
        rel = math.exp(-1.0 / max(1.0, sample_rate * 0.1))
        smoothed = np.ones_like(gain)
        g = 1.0
        for i in range(gain.shape[0]):
            tgt = float(gain[i])
            g = tgt if tgt < g else (rel * g + (1.0 - rel) * tgt)
            smoothed[i] = g
        return sig * smoothed[:, None]

    out = arr
    for _ in range(3):
        cur_lufs, _ = measure_loudness_and_true_peak(out, sample_rate)
        if cur_lufs <= -69.0:
            break
        diff_db = target_lufs - cur_lufs
        if abs(diff_db) < 0.05:
            break
        gain_lin = math.pow(10.0, diff_db / 20.0)
        out = out * float(gain_lin)
        if measure_true_peak_dbtp(out) > max_tp:
            out = _apply_zero_makeup_limiter(out)

    # Final strict true-peak ceiling guarantee (4x oversampled check)
    cur_tp = measure_true_peak_dbtp(out)
    if cur_tp > max_tp:
        safety_db = max_tp - cur_tp - 0.05
        out = out * float(math.pow(10.0, safety_db / 20.0))

    final_lufs, final_tp = measure_loudness_and_true_peak(out, sample_rate)
    return np.ascontiguousarray(out, dtype=np.float32), final_lufs, final_tp
