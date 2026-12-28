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
