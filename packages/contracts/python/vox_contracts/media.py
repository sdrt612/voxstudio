from __future__ import annotations

from datetime import UTC, datetime

from pydantic import BaseModel, Field

from .common import AssetKind


def _utc_now() -> datetime:
    return datetime.now(UTC)


class VoiceRightsMetadata(BaseModel):
    licensor: str
    valid_from: datetime | None = None
    valid_until: datetime | None = None
    allowed_programs: list[str] = Field(default_factory=list)
    notes: str = ""


class CopyrightMetadata(BaseModel):
    source: str
    license_type: str
    attribution: str = ""
    commercial_allowed: bool = True
    tags: list[str] = Field(default_factory=list)


class PeaksData(BaseModel):
    sample_rate: int = Field(default=48000, gt=0)
    channels: int = Field(default=1, ge=1, le=2)
    samples_per_pixel: int = Field(default=512, gt=0)
    duration_ms: int = Field(ge=0)
    min_peaks: list[float] = Field(default_factory=list)
    max_peaks: list[float] = Field(default_factory=list)


class MediaAsset(BaseModel):
    media_asset_id: str
    project_id: str | None = None
    name: str
    kind: AssetKind
    master_s3_key: str
    preview_s3_key: str | None = None
    peaks_s3_key: str | None = None
    duration_ms: int = Field(default=0, ge=0)
    sample_rate: int = Field(default=48000, gt=0)
    bit_depth: int = Field(default=24, ge=8, le=32)
    channels: int = Field(default=1, ge=1, le=8)
    lufs: float | None = None
    true_peak_dbtp: float | None = None
    voice_rights: VoiceRightsMetadata | None = None
    copyright: CopyrightMetadata | None = None
    embedding_model: str | None = None
    created_at: datetime = Field(default_factory=_utc_now)
