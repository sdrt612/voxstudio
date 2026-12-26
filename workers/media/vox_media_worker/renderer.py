from __future__ import annotations

import asyncio
import math
from collections.abc import Awaitable, Callable

import numpy as np
from pydantic import BaseModel

from vox_contracts import (
    EffectChainNode,
    EffectTier,
    LoudnessPreset,
    TimelineJSON,
    TrackType,
)

from .audio_io import read_wav_float32, resample_audio, write_wav_pcm24
from .dsp import (
    apply_volume_envelope,
    apply_zero_crossing_fades,
    compute_lookahead_ducking_gain,
    normalize_loudness_broadcast,
    process_pedalboard_node,
)

AssetLoader = Callable[[str], Awaitable[bytes]]
ExternalFXResolver = Callable[[EffectChainNode, bytes, int], Awaitable[bytes]]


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


async def render_timeline(
    timeline: TimelineJSON,
    asset_loader: AssetLoader,
    external_fx_resolver: ExternalFXResolver | None = None,
    isolate_dsp: bool = False,
) -> tuple[bytes, RenderReport]:
    """Losslessly render a TimelineJSON into a broadcast-normalized 48kHz/24-bit stereo WAV."""
    sample_rate = timeline.sample_rate or 48000
    any_solo = any(t.solo for t in timeline.tracks)
    active_tracks = [
        t for t in timeline.tracks if (t.solo if any_solo else not t.muted)
    ]

    total_ms = 0
    for track in active_tracks:
        for clip in track.clips:
            total_ms = max(total_ms, clip.start_ms + clip.duration_ms)
    total_samples = max(1, int(round(total_ms * sample_rate / 1000.0)))

    asset_cache: dict[str, tuple[np.ndarray, int]] = {}

    async def _load_asset(asset_id: str) -> tuple[np.ndarray, int]:
        if asset_id not in asset_cache:
            wav_bytes = await asset_loader(asset_id)
            arr, sr = await asyncio.to_thread(read_wav_float32, wav_bytes)
            if sr != sample_rate:
                arr = await asyncio.to_thread(resample_audio, arr, sr, sample_rate)
            asset_cache[asset_id] = (_to_stereo(arr), sample_rate)
        return asset_cache[asset_id]

    track_buffers: dict[str, np.ndarray] = {}
    track_types: dict[str, TrackType] = {}
    clips_rendered = 0

    for track in active_tracks:
        buf = np.zeros((total_samples, 2), dtype=np.float32)
        for clip in track.clips:
            src_audio, _ = await _load_asset(clip.media_asset_id)
            start_sample = int(round(clip.start_ms * sample_rate / 1000.0))
            dur_samples = max(1, int(round(clip.duration_ms * sample_rate / 1000.0)))
            src_offset = min(
                src_audio.shape[0],
                int(round(clip.source_offset_ms * sample_rate / 1000.0)),
            )
            sliced = src_audio[src_offset:]

            if track.track_type == TrackType.ROOM_TONE and sliced.shape[0] < dur_samples:
                clip_audio = await asyncio.to_thread(
                    _loop_with_crossfade, sliced, dur_samples, sample_rate
                )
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

            clip_audio = await asyncio.to_thread(
                apply_zero_crossing_fades,
                clip_audio,
                sample_rate,
                clip.fade_in_ms,
                clip.fade_out_ms,
            )

            end_sample = min(total_samples, start_sample + clip_audio.shape[0])
            copy_len = max(0, end_sample - start_sample)
            if copy_len > 0:
                buf[start_sample:end_sample] += clip_audio[:copy_len]
                clips_rendered += 1

        if track.gain_db != 0.0:
            buf *= float(math.pow(10.0, track.gain_db / 20.0))

        if track.effect_chain:
            buf = await _apply_effect_chain(
                buf, sample_rate, track.effect_chain, external_fx_resolver, isolate_dsp
            )
            if buf.shape[0] > total_samples:
                buf = buf[:total_samples]
            elif buf.shape[0] < total_samples:
                pad = np.zeros((total_samples - buf.shape[0], 2), dtype=np.float32)
                buf = np.vstack([buf, pad])

        track_buffers[track.track_id] = buf
        track_types[track.track_id] = track.track_type

    # Apply Lookahead BGM Auto-Ducking driven by dialogue tracks.
    for track in active_tracks:
        if track.track_type != TrackType.BGM or track.auto_ducking is None or not track.auto_ducking.enabled:
            continue
        cfg = track.auto_ducking
        if cfg.trigger_track_ids:
            triggers = [track_buffers[tid] for tid in cfg.trigger_track_ids if tid in track_buffers]
        else:
            triggers = [
                buf
                for tid, buf in track_buffers.items()
                if track_types.get(tid) in {TrackType.DIALOGUE_MAIN, TrackType.DIALOGUE_OVERLAP}
            ]
        if not triggers:
            continue
        trigger_sum = np.sum(triggers, axis=0)
        duck_curve = await asyncio.to_thread(
            compute_lookahead_ducking_gain, trigger_sum, sample_rate, cfg
        )
        track_buffers[track.track_id] *= duck_curve[:, None]

    master = np.zeros((total_samples, 2), dtype=np.float32)
    for buf in track_buffers.values():
        master += buf

    norm_master, final_lufs, final_tp = await asyncio.to_thread(
        normalize_loudness_broadcast, master, sample_rate, timeline.loudness_preset
    )
    wav_bytes = await asyncio.to_thread(write_wav_pcm24, norm_master, sample_rate)

    report = RenderReport(
        duration_ms=int(round(norm_master.shape[0] * 1000.0 / sample_rate)),
        sample_rate=sample_rate,
        bit_depth=24,
        channels=2,
        integrated_lufs=final_lufs,
        true_peak_dbtp=final_tp,
        loudness_preset=timeline.loudness_preset,
        tracks_rendered=len(active_tracks),
        clips_rendered=clips_rendered,
    )
    return wav_bytes, report
