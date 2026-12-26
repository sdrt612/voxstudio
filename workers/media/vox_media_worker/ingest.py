from __future__ import annotations

import asyncio
import json
from typing import Any

from vox_contracts import AssetKind, CopyrightMetadata, MediaAsset, VoiceRightsMetadata

from .audio_io import (
    compute_peaks,
    conform_to_master_wav,
    measure_loudness_and_true_peak,
    read_wav_float32,
    transcode_preview_opus,
)


async def ingest_audio_asset(
    raw_bytes: bytes,
    storage: Any,
    *,
    asset_id: str,
    name: str,
    kind: AssetKind,
    project_id: str | None = None,
    input_ext: str = ".wav",
    voice_rights: VoiceRightsMetadata | None = None,
    copyright: CopyrightMetadata | None = None,
    samples_per_pixel: int = 512,
    target_sample_rate: int = 48000,
) -> MediaAsset:
    """Produce dual-stream media trio (master.wav + preview.opus + peaks.json) and persist to storage."""
    master_wav = await asyncio.to_thread(
        conform_to_master_wav, raw_bytes, input_ext, target_sample_rate
    )
    preview_opus = await asyncio.to_thread(transcode_preview_opus, master_wav)
    audio, sr = await asyncio.to_thread(read_wav_float32, master_wav)
    peaks = await asyncio.to_thread(compute_peaks, audio, sr, samples_per_pixel)
    lufs, true_peak = await asyncio.to_thread(measure_loudness_and_true_peak, audio, sr)

    prefix = f"projects/{project_id}/assets" if project_id else "library/assets"
    master_key = f"{prefix}/{asset_id}/master.wav"
    preview_key = f"{prefix}/{asset_id}/preview.opus"
    peaks_key = f"{prefix}/{asset_id}/peaks.json"
    peaks_bytes = json.dumps(peaks.model_dump(mode="json"), separators=(",", ":")).encode("utf-8")

    await storage.upload_bytes(master_key, master_wav, content_type="audio/wav")
    await storage.upload_bytes(preview_key, preview_opus, content_type="audio/ogg")
    await storage.upload_bytes(peaks_key, peaks_bytes, content_type="application/json")

    return MediaAsset(
        media_asset_id=asset_id,
        project_id=project_id,
        name=name,
        kind=kind,
        master_s3_key=master_key,
        preview_s3_key=preview_key,
        peaks_s3_key=peaks_key,
        duration_ms=peaks.duration_ms,
        sample_rate=sr,
        bit_depth=24,
        channels=int(audio.shape[1]),
        lufs=lufs,
        true_peak_dbtp=true_peak,
        voice_rights=voice_rights,
        copyright=copyright,
    )
