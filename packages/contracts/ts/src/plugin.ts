import type {
  AssetKind,
  AudioProcessOperation,
  EffectTier,
  PluginCapability,
  PluginProviderType,
} from "./common";
import type { CopyrightMetadata } from "./media";
import type { PinyinOverride, QAReport } from "./script";
import type { EffectParameterSpec, ParameterValue } from "./timeline";

export interface PluginConfig {
  plugin_id: string;
  name: string;
  capability: PluginCapability;
  provider_type: PluginProviderType;
  endpoint_url: string | null;
  has_api_key: boolean;
  auth_header: string;
  max_concurrency: number;
  routing_weight: number;
  timeout_s: number;
  enabled: boolean;
  extra_config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface PluginConfigCreate {
  plugin_id: string;
  name: string;
  capability: PluginCapability;
  provider_type?: PluginProviderType;
  endpoint_url?: string | null;
  api_key?: string | null;
  auth_header?: string;
  max_concurrency?: number;
  routing_weight?: number;
  timeout_s?: number;
  enabled?: boolean;
  extra_config?: Record<string, unknown>;
}

export interface PluginConfigUpdate {
  name?: string | null;
  endpoint_url?: string | null;
  api_key?: string | null;
  auth_header?: string | null;
  max_concurrency?: number | null;
  routing_weight?: number | null;
  timeout_s?: number | null;
  enabled?: boolean | null;
  extra_config?: Record<string, unknown> | null;
}

export interface TTSRequest {
  text: string;
  pinyin_overrides: PinyinOverride[];
  voice_id: string | null;
  reference_audio_url: string | null;
  reference_video_url: string | null;
  emotion_tag: string;
  speed_factor: number;
  target_duration_ms: number | null;
  sample_rate: number;
  params: Record<string, unknown>;
}

export interface TTSResponse {
  audio_url: string | null;
  audio_b64: string | null;
  duration_ms: number;
  sample_rate: number;
  bit_depth: number;
  stems: Record<string, string>;
  metadata: Record<string, unknown>;
}

export interface AudioProcessRequest {
  operation: AudioProcessOperation;
  audio_url: string | null;
  audio_b64: string | null;
  target_sample_rate: number;
  params: Record<string, unknown>;
}

export interface AudioProcessResponse {
  operation: AudioProcessOperation;
  output_audio_url: string | null;
  output_audio_b64: string | null;
  stems_b64: Record<string, string>;
  stems_url: Record<string, string>;
  sample_rate: number;
  bit_depth: number;
  metadata: Record<string, unknown>;
}

export interface ASRQARequest {
  expected_text: string;
  audio_url: string | null;
  audio_b64: string | null;
  language: string;
  params: Record<string, unknown>;
}

export interface ASRQAResponse {
  qa_report: QAReport;
  metadata: Record<string, unknown>;
}

export interface LLMChatMessage {
  role: string;
  content: string;
  tool_calls?: Array<Record<string, unknown>> | null;
  tool_call_id?: string | null;
  name?: string | null;
}

export interface LLMRequest {
  messages: LLMChatMessage[];
  model: string | null;
  temperature: number;
  response_schema: Record<string, unknown> | null;
  tools?: Array<Record<string, unknown>> | null;
  tool_choice?: string | Record<string, unknown> | null;
  params: Record<string, unknown>;
}

export interface LLMResponse {
  content: string;
  parsed_json: Record<string, unknown> | null;
  tool_calls?: Array<Record<string, unknown>>;
  model: string;
  usage: Record<string, number>;
}

export interface MediaSearchRequest {
  query: string;
  kinds: AssetKind[];
  mood: string | null;
  limit: number;
  params: Record<string, unknown>;
}

export interface MediaSearchHit {
  asset_id: string;
  title: string;
  kind: AssetKind;
  preview_url: string | null;
  download_url: string | null;
  duration_ms: number;
  score: number;
  mood_tags: string[];
  copyright: CopyrightMetadata;
}

export interface MediaSearchResponse {
  hits: MediaSearchHit[];
  total: number;
}

export interface AudioFXDescribeResponse {
  plugin_id: string;
  effect_name: string;
  tier: EffectTier;
  parameters: EffectParameterSpec[];
  presets: Record<string, Record<string, ParameterValue>>;
}

export interface AudioFXRequest {
  effect_name: string;
  audio_url: string | null;
  audio_b64: string | null;
  parameters: Record<string, ParameterValue>;
  raw_state_b64: string | null;
  audition_start_ms: number | null;
  audition_duration_ms: number | null;
  sample_rate: number;
}

export interface AudioFXResponse {
  output_audio_url: string | null;
  output_audio_b64: string | null;
  raw_state_b64: string | null;
  sample_rate: number;
  bit_depth: number;
  duration_ms: number;
  metadata: Record<string, unknown>;
}

export interface WebhookEnvelope {
  event_id: string;
  plugin_id: string;
  capability: PluginCapability;
  job_id: string;
  status: string;
  payload: Record<string, unknown>;
  error: string | null;
  sent_at: string;
}
