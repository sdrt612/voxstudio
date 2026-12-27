from __future__ import annotations

import asyncio
import io
import math
import tempfile
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from pathlib import Path

import numpy as np
import soundfile as sf
from pydantic import BaseModel

from vox_contracts import (
    EffectChainNode,
    EffectTier,
    LoudnessPreset,
    TimelineJSON,
    TrackType,
)

from .audio_io import (
    measure_loudness_and_true_peak,
    read_wav_float32,
    resample_audio,
)
from .dsp import (
    apply_rate_stretch,
    apply_stereo_pan,
    apply_volume_envelope,
    apply_zero_crossing_fades,
    compute_lookahead_ducking_gain,
    normalize_loudness_broadcast,
    process_pedalboard_node,
)

AssetLoader = Callable[[str], Awaitable[bytes]]
ExternalFXResolver = Callable[[EffectChainNode, bytes, int], Awaitable[bytes]]
ProgressCallback = Callable[[int, str], None]

CHUNK_SECONDS = 30
DEFAULT_ASSET_CACHE_MB = 256.0


class RenderReport(BaseModel):
    duration_ms: int
    sample_rate: int
    bit_depth: int
    channels: int
    integrated_lufs: float
    true_peak_dbtp: float
    loudness_preset: LoudnessPreset
    tracks_rendered: int
    clips_rendered: int
    cache_evictions: int = 0
    loudness_normalized: bool = True


def _to_stereo(audio: np.ndarray) -> np.ndarray:
    if audio.ndim == 1:
        return np.repeat(audio[:, None], 2, axis=1).astype(np.float32)
    if audio.shape[1] == 1:
        return np.repeat(audio, 2, axis=1).astype(np.float32)
    if audio.shape[1] == 2:
        return np.ascontiguousarray(audio, dtype=np.float32)
    return np.ascontiguousarray(audio[:, :2], dtype=np.float32)


def _loop_with_crossfade(src: np.ndarray, target_samples: int, sample_rate: int) -> np.ndarray:
    """Seamlessly tile room tone audio to cover target_samples with 50ms crossfade."""
    if src.shape[0] == 0:
        return np.zeros((target_samples, src.shape[1]), dtype=np.float32)
    if src.shape[0] >= target_samples:
        return np.array(src[:target_samples], dtype=np.float32, copy=True)

    xfade = min(int(sample_rate * 0.05), src.shape[0] // 4)
    out = np.zeros((target_samples, src.shape[1]), dtype=np.float32)
    write_pos = 0
    first = True
    while write_pos < target_samples:
        chunk = src
        if first or xfade <= 1:
            copy_len = min(chunk.shape[0], target_samples - write_pos)
            out[write_pos : write_pos + copy_len] = chunk[:copy_len]
            write_pos += copy_len
            first = False
        else:
            ov = min(xfade, write_pos, chunk.shape[0])
            fade_out = np.linspace(1.0, 0.0, ov, dtype=np.float32)[:, None]
            fade_in = np.linspace(0.0, 1.0, ov, dtype=np.float32)[:, None]
            out[write_pos - ov : write_pos] = (
                out[write_pos - ov : write_pos] * fade_out + chunk[:ov] * fade_in
            )
            rem = min(chunk.shape[0] - ov, target_samples - write_pos)
            if rem > 0:
                out[write_pos : write_pos + rem] = chunk[ov : ov + rem]
            write_pos += rem
    return out


async def _apply_effect_chain(
    audio: np.ndarray,
    sample_rate: int,
    chain: list[EffectChainNode],
    external_fx_resolver: ExternalFXResolver | None,
    isolate_dsp: bool,
) -> np.ndarray:
    from .audio_io import write_wav_pcm24

    cur = np.asarray(audio, dtype=np.float32)
    for node in chain:
        if node.bypass:
            continue
        if node.tier == EffectTier.EXTERNAL_VST:
            if external_fx_resolver is None:
                continue
            in_wav = await asyncio.to_thread(write_wav_pcm24, cur, sample_rate)
            out_wav = await external_fx_resolver(node, in_wav, sample_rate)
            processed, proc_sr = await asyncio.to_thread(read_wav_float32, out_wav)
            if proc_sr != sample_rate:
                processed = await asyncio.to_thread(resample_audio, processed, proc_sr, sample_rate)
            cur = _to_stereo(processed)
        else:
            cur = await asyncio.to_thread(process_pedalboard_node, cur, sample_rate, node, isolate_dsp)
            cur = _to_stereo(cur)
    return cur


class _LRUAssetCache:
    """Memory-bounded LRU cache for decoded float32 stereo audio assets."""

    def __init__(self, max_bytes: int) -> None:
        self.max_bytes = max(1, max_bytes)
        self._items: OrderedDict[str, tuple[np.ndarray, int]] = OrderedDict()
        self.used_bytes = 0
        self.evictions = 0

    def get(self, key: str) -> tuple[np.ndarray, int] | None:
        item = self._items.get(key)
        if item is not None:
            self._items.move_to_end(key)
        return item

    def put(self, key: str, value: tuple[np.ndarray, int]) -> None:
        arr = value[0]
        nbytes = int(arr.nbytes)
        if key in self._items:
            old = self._items.pop(key)
            self.used_bytes -= int(old[0].nbytes)
        while self._items and (self.used_bytes + nbytes > self.max_bytes):
            _, evicted = self._items.popitem(last=False)
            self.used_bytes -= int(evicted[0].nbytes)
            self.evictions += 1
        self._items[key] = value
        self.used_bytes += nbytes


def _write_memmap_wav_chunked(
    arr: np.ndarray,
    sample_rate: int,
    chunk_samples: int,
) -> bytes:
    """Stream-encode a memmap/ndarray stereo float32 buffer to 24-bit PCM WAV in chunks."""
    buf = io.BytesIO()
    total = arr.shape[0]
    channels = arr.shape[1] if arr.ndim == 2 else 1
    with sf.SoundFile(buf, mode="w", samplerate=sample_rate, channels=channels, format="WAV", subtype="PCM_24") as f:
        for start in range(0, total, chunk_samples):
            end = min(total, start + chunk_samples)
            f.write(np.clip(arr[start:end], -1.0, 1.0))
    return buf.getvalue()


async def render_timeline(
    timeline: TimelineJSON,
    asset_loader: AssetLoader,
    external_fx_resolver: ExternalFXResolver | None = None,
    isolate_dsp: bool = False,
    *,
    max_asset_cache_mb: float = DEFAULT_ASSET_CACHE_MB,
    skip_loudness_norm: bool = False,
    on_progress: ProgressCallback | None = None,
) -> tuple[bytes, RenderReport]:
    """Memory-bounded memmap + chunked 48kHz/24-bit stereo renderer with LRU asset caching."""
    sample_rate = timeline.sample_rate or 48000
    chunk_samples = max(sample_rate, int(sample_rate * CHUNK_SECONDS))
    any_solo = any(t.solo for t in timeline.tracks)
    active_tracks = [
        t for t in timeline.tracks if (t.solo if any_solo else not t.muted)
    ]

    total_ms = 0
    for track in active_tracks:
        for clip in track.clips:
            total_ms = max(total_ms, clip.start_ms + clip.duration_ms)
    total_samples = max(1, int(round(total_ms * sample_rate / 1000.0)))

    cache = _LRUAssetCache(max_bytes=int(max(0.01, max_asset_cache_mb) * 1024 * 1024))

    async def _load_asset(asset_id: str) -> tuple[np.ndarray, int]:
        cached = cache.get(asset_id)
        if cached is not None:
            return cached
        wav_bytes = await asset_loader(asset_id)
        arr, sr = await asyncio.to_thread(read_wav_float32, wav_bytes)
        if sr != sample_rate:
            arr = await asyncio.to_thread(resample_audio, arr, sr, sample_rate)
        entry = (_to_stereo(arr), sample_rate)
        cache.put(asset_id, entry)
        return entry

    if on_progress:
        on_progress(10, f"准备渲染 {len(active_tracks)} 条活跃轨道（memmap 流式混音）")

    with tempfile.TemporaryDirectory(prefix="vox_mix_") as tmpdir:
        tmp_path = Path(tmpdir)
        track_memmaps: dict[str, np.memmap] = {}
        track_types: dict[str, TrackType] = {}
        clips_rendered = 0
        total_tracks = max(1, len(active_tracks))

        for t_idx, track in enumerate(active_tracks):
            mm_path = tmp_path / f"track_{t_idx}.f32"
            buf = np.memmap(mm_path, dtype=np.float32, mode="w+", shape=(total_samples, 2))

            sorted_clips = sorted(track.clips, key=lambda c: (c.start_ms, c.clip_id))
            last_end_sample = 0

            for clip in sorted_clips:
                src_audio, _ = await _load_asset(clip.media_asset_id)
                start_sample = int(round(clip.start_ms * sample_rate / 1000.0))
                dur_samples = max(1, int(round(clip.duration_ms * sample_rate / 1000.0)))
                rate = float(getattr(clip, "playback_rate", 1.0) or 1.0)
                src_offset = min(
                    src_audio.shape[0],
                    int(round(clip.source_offset_ms * sample_rate / 1000.0)),
                )
                sliced = src_audio[src_offset:]

                if track.track_type == TrackType.ROOM_TONE and sliced.shape[0] < dur_samples:
                    clip_audio = await asyncio.to_thread(
                        _loop_with_crossfade, sliced, dur_samples, sample_rate
                    )
                elif abs(rate - 1.0) > 1e-3:
                    needed_src = max(1, int(round(dur_samples * rate)))
                    stretched = await asyncio.to_thread(
                        apply_rate_stretch, np.array(sliced[:needed_src], dtype=np.float32, copy=True), sample_rate, rate
                    )
                    clip_audio = np.array(stretched[:dur_samples], dtype=np.float32, copy=True)
                else:
                    clip_audio = np.array(sliced[:dur_samples], dtype=np.float32, copy=True)

                if clip_audio.shape[0] == 0:
                    continue

                if clip.gain_db != 0.0:
                    clip_audio *= float(math.pow(10.0, clip.gain_db / 20.0))

                if clip.volume_envelope:
                    clip_audio = await asyncio.to_thread(
                        apply_volume_envelope, clip_audio, sample_rate, clip.volume_envelope
                    )

                if clip.effect_chain:
                    clip_audio = await _apply_effect_chain(
                        clip_audio, sample_rate, clip.effect_chain, external_fx_resolver, isolate_dsp
                    )

                clip_pan = float(getattr(clip, "pan", 0.0) or 0.0)
                clip_pan_env = list(getattr(clip, "pan_envelope", None) or [])
                if abs(clip_pan) > 1e-5 or clip_pan_env:
                    clip_audio = await asyncio.to_thread(
                        apply_stereo_pan, clip_audio, sample_rate, clip_pan, clip_pan_env
                    )

                clip_audio = await asyncio.to_thread(
                    apply_zero_crossing_fades,
                    clip_audio,
                    sample_rate,
                    clip.fade_in_ms,
                    clip.fade_out_ms,
                    5,
                    True,
                    getattr(clip, "fade_in_curve", "s_curve"),
                    getattr(clip, "fade_out_curve", "s_curve"),
                )

                end_sample = min(total_samples, start_sample + clip_audio.shape[0])
                copy_len = max(0, end_sample - start_sample)
                if copy_len > 0:
                    # Auto equal-power crossfade when consecutive clips overlap on the same track
                    if start_sample < last_end_sample:
                        ov_len = min(copy_len, last_end_sample - start_sample)
                        if ov_len > 1:
                            theta = np.linspace(0.0, np.pi / 2.0, ov_len, dtype=np.float32)[:, None]
                            buf[start_sample : start_sample + ov_len] *= np.cos(theta)
                            clip_audio[:ov_len] *= np.sin(theta)
                    buf[start_sample:end_sample] += clip_audio[:copy_len]
                    last_end_sample = max(last_end_sample, end_sample)
                    clips_rendered += 1

            # Track-level gain and equal-power pan applied in chunks to stay memory-bounded
            if track.gain_db != 0.0:
                gain_lin = float(math.pow(10.0, track.gain_db / 20.0))
                for s in range(0, total_samples, chunk_samples):
                    e = min(total_samples, s + chunk_samples)
                    buf[s:e] *= gain_lin

            track_pan = float(getattr(track, "pan", 0.0) or 0.0)
            if abs(track_pan) > 1e-5:
                for s in range(0, total_samples, chunk_samples):
                    e = min(total_samples, s + chunk_samples)
                    buf[s:e] = apply_stereo_pan(buf[s:e], sample_rate, track_pan)

            if track.effect_chain:
                processed = await _apply_effect_chain(
                    np.array(buf, dtype=np.float32),
                    sample_rate,
                    track.effect_chain,
                    external_fx_resolver,
                    isolate_dsp,
                )
                buf[:] = 0.0
                copy_n = min(total_samples, processed.shape[0])
                buf[:copy_n] = processed[:copy_n]

            buf.flush()
            track_memmaps[track.track_id] = buf
            track_types[track.track_id] = track.track_type
            if on_progress:
                pct = 10 + int(((t_idx + 1) / total_tracks) * 45)
                on_progress(pct, f"已完成轨道 {track.name} ({t_idx + 1}/{total_tracks})")

        # Apply Lookahead BGM Auto-Ducking driven by dialogue tracks (chunk-summed trigger).
        for track in active_tracks:
            if track.track_type != TrackType.BGM or track.auto_ducking is None or not track.auto_ducking.enabled:
                continue
            cfg = track.auto_ducking
            if cfg.trigger_track_ids:
                triggers = [track_memmaps[tid] for tid in cfg.trigger_track_ids if tid in track_memmaps]
            else:
                triggers = [
                    buf
                    for tid, buf in track_memmaps.items()
                    if track_types.get(tid) in {TrackType.DIALOGUE_MAIN, TrackType.DIALOGUE_OVERLAP}
                ]
            if not triggers:
                continue
            trig_mm = np.memmap(
                tmp_path / f"trig_{track.track_id}.f32",
                dtype=np.float32,
                mode="w+",
                shape=(total_samples, 2),
            )
            for s in range(0, total_samples, chunk_samples):
                e = min(total_samples, s + chunk_samples)
                acc = np.zeros((e - s, 2), dtype=np.float32)
                for tr_buf in triggers:
                    acc += tr_buf[s:e]
                trig_mm[s:e] = acc
            duck_curve = await asyncio.to_thread(
                compute_lookahead_ducking_gain, trig_mm, sample_rate, cfg
            )
            bgm_buf = track_memmaps[track.track_id]
            for s in range(0, total_samples, chunk_samples):
                e = min(total_samples, s + chunk_samples)
                bgm_buf[s:e] *= duck_curve[s:e, None]
            bgm_buf.flush()
            del trig_mm

        # Chunked master summation into memmap
        master_mm = np.memmap(
            tmp_path / "master.f32", dtype=np.float32, mode="w+", shape=(total_samples, 2)
        )
        for s in range(0, total_samples, chunk_samples):
            e = min(total_samples, s + chunk_samples)
            acc = np.zeros((e - s, 2), dtype=np.float32)
            for buf in track_memmaps.values():
                acc += buf[s:e]
            master_mm[s:e] = acc
        master_mm.flush()

        # Release track memmaps early
        track_memmaps.clear()

        if on_progress:
            on_progress(72, "正在执行响度测量与广电级真峰值控制")

        if skip_loudness_norm:
            final_lufs, final_tp = await asyncio.to_thread(
                measure_loudness_and_true_peak, np.asarray(master_mm), sample_rate
            )
            out_buf: np.ndarray = master_mm
        else:
            norm_master, final_lufs, final_tp = await asyncio.to_thread(
                normalize_loudness_broadcast, np.asarray(master_mm), sample_rate, timeline.loudness_preset
            )
            out_buf = norm_master

        if on_progress:
            on_progress(88, "正在流式封装 48kHz/24-bit WAV")

        wav_bytes = await asyncio.to_thread(
            _write_memmap_wav_chunked, out_buf, sample_rate, chunk_samples
        )
        duration_ms = int(round(out_buf.shape[0] * 1000.0 / sample_rate))
        del master_mm

    report = RenderReport(
        duration_ms=duration_ms,
        sample_rate=sample_rate,
        bit_depth=24,
        channels=2,
        integrated_lufs=final_lufs,
        true_peak_dbtp=final_tp,
        loudness_preset=timeline.loudness_preset,
        tracks_rendered=len(active_tracks),
        clips_rendered=clips_rendered,
        cache_evictions=cache.evictions,
        loudness_normalized=not skip_loudness_norm,
    )
    if on_progress:
        on_progress(100, "混音渲染完成")
    return wav_bytes, report
