export type AgentSessionMode = "plan" | "execute";
export type AgentSessionStatus = "idle" | "running" | "awaiting_approval";
export type AgentMessageRole = "user" | "assistant" | "tool" | "system";
export type AgentApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "executed"
  | "failed";
export type AgentToolRisk =
  | "read"
  | "write"
  | "paid_async"
  | "overwrite_risk"
  | "workflow";

export interface AgentToolSpec {
  name: string;
  title: string;
  description: string;
  risk: AgentToolRisk;
  requires_approval: boolean;
  parameters_schema: Record<string, unknown>;
}

export interface AgentApproval {
  approval_id: string;
  session_id: string;
  message_id: string | null;
  tool_name: string;
  title: string;
  summary: string;
  arguments: Record<string, unknown>;
  estimated_cost: Record<string, unknown>;
  status: AgentApprovalStatus;
  requested_by: string;
  decided_by: string | null;
  decision_note: string | null;
  result: Record<string, unknown> | null;
  created_at: string;
  decided_at: string | null;
}

export interface AgentMessage {
  message_id: string;
  session_id: string;
  parent_id: string | null;
  role: AgentMessageRole;
  content: string;
  selected_node_ids: string[];
  tool_calls: Array<Record<string, unknown>>;
  tool_result: Record<string, unknown> | null;
  undo_snapshot_id: string | null;
  changed_node_ids: string[];
  model_plugin_id: string | null;
  token_estimate: number;
  created_at: string;
}

export interface AgentSession {
  session_id: string;
  project_id: string | null;
  episode_id: string | null;
  user_id: string;
  title: string;
  mode: AgentSessionMode;
  active_leaf_message_id: string | null;
  summary_text: string | null;
  status: AgentSessionStatus;
  created_at: string;
  updated_at: string;
}

export interface AgentSessionDetail {
  session: AgentSession;
  messages: AgentMessage[];
  branch_messages: AgentMessage[];
  approvals: AgentApproval[];
  active_jobs: Array<Record<string, unknown>>;
}

export interface AgentStreamEvent {
  event: string;
  data: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// v5.0 Per-User Audio Sandbox Pool, QA Reports & Bidirectional Mirror Sync
// ---------------------------------------------------------------------------

export type SandboxLifecycleStatus = "starting" | "running" | "idle" | "stopped";

export interface SandboxStatus {
  sandbox_id: string;
  user_id: string;
  status: SandboxLifecycleStatus;
  active_episode_id: string | null;
  active_count: number;
  max_concurrent: number;
  cpu_limit: number;
  memory_limit_mb: number;
  disk_used_mb: number;
  disk_quota_mb: number;
  backend: string;
  last_active_at: string | null;
}

export interface AudioQAIssue {
  code: string;
  severity: "warning" | "error";
  detail: string;
  suggested_fix: string;
}

export interface AudioQAReport {
  report_id: string;
  episode_id: string | null;
  asset_id: string | null;
  node_id: string | null;
  passed: boolean;
  lufs: number | null;
  true_peak_dbtp: number | null;
  duration_sec: number | null;
  asr_text: string | null;
  cer_ratio: number | null;
  issues: AudioQAIssue[];
  auto_fix_attempts: number;
  created_at: string;
}

export interface WorkspaceApplyResult {
  ok: boolean;
  new_revision: number;
  snapshot_id: string | null;
  changed_node_ids: string[];
  changed_clip_ids: string[];
  created_asset_ids: string[];
  conflicts: Array<Record<string, unknown>>;
  locked_violations: Array<Record<string, unknown>>;
  validation_errors: string[];
  plan_md: string | null;
}
