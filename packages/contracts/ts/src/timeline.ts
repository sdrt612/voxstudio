import type { EffectTier, LoudnessPreset, TrackType } from "./common";

export type ParameterValue = number | string | boolean;

export interface EffectParameterSpec {
  name: string;
  label: string;
  param_type: string;
  default: ParameterValue;
  min_value: number | null;
  max_value: number | null;
  unit: string | null;
  choices: string[];
}

export interface EffectChainNode {
  node_id: string;
  plugin_id: string;
  effect_name: string;
  tier: EffectTier;
  bypass: boolean;
  parameters: Record<string, ParameterValue>;
  raw_state_b64: string | null;
}

export interface VolumeEnvelopePoint {
  offset_ms: number;
  gain_db: number;
}

export interface AutoDuckingConfig {
  enabled: boolean;
  trigger_track_ids: string[];
  lookahead_ms: number;
  duck_db: number;
  attack_ms: number;
  release_ms: number;
}

export interface AudioClip {
  clip_id: string;
  media_asset_id: string;
  linked_line_id: string | null;
  start_ms: number;
  duration_ms: number;
  source_offset_ms: number;
  gain_db: number;
  fade_in_ms: number;
  fade_out_ms: number;
  volume_envelope: VolumeEnvelopePoint[];
  effect_chain: EffectChainNode[];
}

export interface TimelineTrack {
  track_id: string;
  name: string;
  track_type: TrackType;
  muted: boolean;
  solo: boolean;
  gain_db: number;
  auto_ducking: AutoDuckingConfig | null;
  clips: AudioClip[];
  effect_chain: EffectChainNode[];
}

export interface TimelineJSON {
  episode_id: string;
  sample_rate: number;
  bit_depth: number;
  is_magnetic: boolean;
  video_asset_id: string | null;
  loudness_preset: LoudnessPreset;
  tracks: TimelineTrack[];
}
