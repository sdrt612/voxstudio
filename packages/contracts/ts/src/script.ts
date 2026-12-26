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
  room_tone_asset_id: string | null;
  lines: ScriptLine[];
}

export interface ScriptIR {
  episode_id: string;
  characters: CharacterBible[];
  scenes: ScriptScene[];
  version: number;
}
