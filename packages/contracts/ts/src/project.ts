import type { PluginCapability, ProjectMode, ProjectRole, ReviewStage } from "./common";

export interface ProjectMember {
  user_id: string;
  display_name: string;
  role: ProjectRole;
}

export interface PluginUsageRecord {
  plugin_id: string;
  capability: PluginCapability;
  call_count: number;
  total_duration_ms: number;
  estimated_cost_usd: number;
}

export interface VersionSnapshot {
  snapshot_id: string;
  episode_id: string;
  version_number: number;
  label: string;
  created_by: string;
  created_at: string;
  payload: Record<string, unknown>;
}

export interface Episode {
  episode_id: string;
  project_id: string;
  title: string;
  episode_number: number;
  review_stage: ReviewStage;
  script_ir: Record<string, unknown> | null;
  canvas_graph: Record<string, unknown> | null;
  timeline_json: Record<string, unknown> | null;
  snapshots: VersionSnapshot[];
  duration_ms?: number;
  latest_master_asset_id?: string | null;
  has_script?: boolean;
  has_canvas?: boolean;
  has_timeline?: boolean;
  created_at: string;
  updated_at: string;
}

export interface BroadcastPackaging {
  intro_jingle_asset_id?: string | null;
  outro_jingle_asset_id?: string | null;
  stinger_asset_id?: string | null;
  bed_music_asset_id?: string | null;
  bed_music_gain_db?: number;
  bed_music_auto_ducking?: boolean;
}

export interface Project {
  project_id: string;
  title: string;
  mode: ProjectMode;
  description: string;
  cover_s3_key?: string | null;
  cover_preset?: string | null;
  cover_url?: string | null;
  program_format?: string | null;
  default_skill_ids?: string[];
  target_duration_s?: number | null;
  template_episode_id?: string | null;
  broadcast_packaging?: BroadcastPackaging | null;
  members: ProjectMember[];
  episodes: Episode[];
  plugin_usage: PluginUsageRecord[];
  episode_count?: number;
  total_duration_ms?: number;
  character_count?: number;
  latest_stage?: ReviewStage;
  created_at: string;
  updated_at: string;
}
