export const CONTRACT_VERSION = "0.1.0" as const;

export const PROJECT_MODES = [
  "audiobook",
  "radio_drama",
  "radio_program",
  "video_dubbing",
] as const;
export type ProjectMode = (typeof PROJECT_MODES)[number];

export const REVIEW_STAGES = [
  "draft",
  "review_1",
  "review_2",
  "review_3",
  "final",
] as const;
export type ReviewStage = (typeof REVIEW_STAGES)[number];

export const REVIEW_STATUSES = ["open", "resolved"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const LOUDNESS_PRESETS = [
  "broadcast_ebu",
  "broadcast_atsc",
  "podcast_drama",
  "web_streaming",
] as const;
export type LoudnessPreset = (typeof LOUDNESS_PRESETS)[number];

export const LOUDNESS_TARGETS: Record<
  LoudnessPreset,
  { lufs: number; true_peak_dbtp: number }
> = {
  broadcast_ebu: { lufs: -23.0, true_peak_dbtp: -1.5 },
  broadcast_atsc: { lufs: -24.0, true_peak_dbtp: -1.5 },
  podcast_drama: { lufs: -18.0, true_peak_dbtp: -1.5 },
  web_streaming: { lufs: -14.0, true_peak_dbtp: -1.0 },
};

export const PLUGIN_CAPABILITIES = [
  "tts",
  "audio_process",
  "asr_qa",
  "llm",
  "media_search",
  "audio_fx",
] as const;
export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

export const PLUGIN_PROVIDER_TYPES = ["mock", "http", "builtin"] as const;
export type PluginProviderType = (typeof PLUGIN_PROVIDER_TYPES)[number];

export const ASSET_KINDS = [
  "voice_master",
  "dialogue_take",
  "bgm",
  "sfx",
  "room_tone",
  "video",
  "ir_impulse",
  "export_master",
] as const;
export type AssetKind = (typeof ASSET_KINDS)[number];

export const EFFECT_TIERS = [
  "web_ir_preset",
  "builtin_dsp",
  "external_vst",
] as const;
export type EffectTier = (typeof EFFECT_TIERS)[number];

export const TRACK_TYPES = [
  "dialogue_main",
  "dialogue_overlap",
  "sfx_anchored",
  "bgm",
  "room_tone",
] as const;
export type TrackType = (typeof TRACK_TYPES)[number];

export const CANVAS_NODE_TYPES = [
  "script_node",
  "scene_group_node",
  "character_voice_node",
  "take_compare_node",
  "audio_fx_node",
  "music_sfx_node",
  "review_sticky_node",
] as const;
export type CanvasNodeType = (typeof CANVAS_NODE_TYPES)[number];

export const PROJECT_ROLES = [
  "owner",
  "director",
  "editor",
  "sound_designer",
  "reviewer",
] as const;
export type ProjectRole = (typeof PROJECT_ROLES)[number];

export const AUDIO_PROCESS_OPERATIONS = [
  "super_resolution",
  "denoise",
  "stem_separation",
] as const;
export type AudioProcessOperation = (typeof AUDIO_PROCESS_OPERATIONS)[number];
