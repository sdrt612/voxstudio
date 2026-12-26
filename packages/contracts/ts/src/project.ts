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
  created_at: string;
  updated_at: string;
}

export interface Project {
  project_id: string;
  title: string;
  mode: ProjectMode;
  description: string;
  members: ProjectMember[];
  episodes: Episode[];
  plugin_usage: PluginUsageRecord[];
  created_at: string;
  updated_at: string;
}
