from __future__ import annotations

from pydantic import BaseModel, Field

from .common import EffectTier, LoudnessPreset, TrackType


class EffectParameterSpec(BaseModel):
    name: str
    label: str
    param_type: str  # float | int | bool | enum
    default: float | int | str | bool
    min_value: float | None = None
    max_value: float | None = None
    unit: str | None = None
    choices: list[str] = Field(default_factory=list)


class EffectChainNode(BaseModel):
    node_id: str
    plugin_id: str
    effect_name: str
    tier: EffectTier
    bypass: bool = False
    parameters: dict[str, float | int | str | bool] = Field(default_factory=dict)
    raw_state_b64: str | None = None


class VolumeEnvelopePoint(BaseModel):
    offset_ms: int = Field(ge=0)
    gain_db: float


class AutoDuckingConfig(BaseModel):
    enabled: bool = True
    trigger_track_ids: list[str] = Field(default_factory=list)
    lookahead_ms: int = Field(default=120, ge=0, le=2000)
    duck_db: float = Field(default=-12.0, le=0.0, ge=-48.0)
    attack_ms: int = Field(default=80, ge=5, le=2000)
    release_ms: int = Field(default=350, ge=10, le=5000)


class AudioClip(BaseModel):
    clip_id: str
    media_asset_id: str
    linked_line_id: str | None = None
    start_ms: int = Field(ge=0)
    duration_ms: int = Field(gt=0)
    source_offset_ms: int = Field(default=0, ge=0)
    gain_db: float = 0.0
    fade_in_ms: int = Field(default=10, ge=0)
    fade_out_ms: int = Field(default=10, ge=0)
    volume_envelope: list[VolumeEnvelopePoint] = Field(default_factory=list)
    effect_chain: list[EffectChainNode] = Field(default_factory=list)


class TimelineTrack(BaseModel):
    track_id: str
    name: str
    track_type: TrackType
    muted: bool = False
    solo: bool = False
    gain_db: float = 0.0
    auto_ducking: AutoDuckingConfig | None = None
    clips: list[AudioClip] = Field(default_factory=list)
    effect_chain: list[EffectChainNode] = Field(default_factory=list)


class TimelineJSON(BaseModel):
    episode_id: str
    sample_rate: int = Field(default=48000, gt=0)
    bit_depth: int = Field(default=24, ge=16, le=32)
    is_magnetic: bool = True
    video_asset_id: str | None = None
    loudness_preset: LoudnessPreset = LoudnessPreset.BROADCAST_EBU
    tracks: list[TimelineTrack] = Field(default_factory=list)
