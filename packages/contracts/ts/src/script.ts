export interface CharacterBible {
  character_id: string;
  name: string;
  aliases: string[];
  voice_asset_id: string | null;
  preferred_tts_plugin_id: string | null;
  default_params: Record<string, unknown>;
}

export interface PinyinOverride {
  char_index: number;
  text: string;
  pinyin: string;
}

export interface WordDiffItem {
  op: string;
  expected: string;
  actual: string;
  start_index: number;
  end_index: number;
}

export interface QAReport {
  status: string;
  transcript: string;
  cer: number;
  diffs: WordDiffItem[];
  checked_at: string | null;
  plugin_id: string | null;
}

export interface LineTake {
  take_id: string;
  plugin_id: string;
  media_asset_id: string;
  duration_ms: number;
  emotion_tag: string;
  speed_factor: number;
  params: Record<string, unknown>;
  created_at: string;
}

export interface ScriptLine {
  line_id: string;
  character_id: string;
  text: string;
  prompt_directive?: string;
  pinyin_overrides: PinyinOverride[];
  emotion_tag: string;
  speed_factor: number;
  target_duration_ms: number | null;
  sfx_hints: string[];
  bgm_mood: string | null;
  active_take_id: string | null;
  takes: LineTake[];
  qa_report: QAReport | null;
}

export interface ScriptScene {
  scene_id: string;
  title: string;
  description: string;
  production_mode?: "per_line" | "seed_audio_omni";
  scene_kind?: "dialogue" | "audio_slot";
  slot_role?: "song" | "jingle" | "field_recording" | "hotline_clip" | "bed_music" | null;
  slot_media_asset_id?: string | null;
  slot_media_name?: string | null;
  slot_duration_ms?: number | null;
  slot_track_type?: "bgm" | "sfx_anchored" | "dialogue_main" | null;
  slot_gain_db?: number;
  slot_auto_ducking?: boolean;
  director_prompt?: string;
  is_dirty?: boolean;
  attached_skill_ids?: string[];
  omni_params?: Record<string, unknown>;
  target_duration_s?: number | null;
  segment_type?: string | null;
  room_tone_asset_id: string | null;
  lines: ScriptLine[];
}

export interface ScriptIR {
  episode_id: string;
  characters: CharacterBible[];
  scenes: ScriptScene[];
  version: number;
}
