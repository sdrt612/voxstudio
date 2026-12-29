from __future__ import annotations

from datetime import UTC, datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


def _utc_now() -> datetime:
    return datetime.now(UTC)


AgentSessionMode = Literal["plan", "execute"]
AgentSessionStatus = Literal["idle", "running", "awaiting_approval"]
AgentMessageRole = Literal["user", "assistant", "tool", "system"]
AgentApprovalStatus = Literal["pending", "approved", "rejected", "executed", "failed"]
AgentToolRisk = Literal["read", "write", "paid_async", "overwrite_risk", "workflow"]


class AgentToolSpec(BaseModel):
    name: str
    title: str
    description: str
    risk: AgentToolRisk
    requires_approval: bool = False
    parameters_schema: dict[str, Any] = Field(default_factory=dict)


class AgentApproval(BaseModel):
    approval_id: str
    session_id: str
    message_id: str | None = None
    tool_name: str
    title: str
    summary: str
    arguments: dict[str, Any] = Field(default_factory=dict)
    estimated_cost: dict[str, Any] = Field(default_factory=dict)
    status: AgentApprovalStatus = "pending"
    requested_by: str
    decided_by: str | None = None
    decision_note: str | None = None
    result: dict[str, Any] | None = None
    created_at: datetime = Field(default_factory=_utc_now)
    decided_at: datetime | None = None


class AgentMessage(BaseModel):
    message_id: str
    session_id: str
    parent_id: str | None = None
    role: AgentMessageRole
    content: str = ""
    selected_node_ids: list[str] = Field(default_factory=list)
    tool_calls: list[dict[str, Any]] = Field(default_factory=list)
    tool_result: dict[str, Any] | None = None
    undo_snapshot_id: str | None = None
    changed_node_ids: list[str] = Field(default_factory=list)
    model_plugin_id: str | None = None
    token_estimate: int = 0
    created_at: datetime = Field(default_factory=_utc_now)


class AgentSession(BaseModel):
    session_id: str
    project_id: str | None = None
    episode_id: str | None = None
    user_id: str
    title: str = "AI 副导演会话"
    mode: AgentSessionMode = "plan"
    active_leaf_message_id: str | None = None
    summary_text: str | None = None
    status: AgentSessionStatus = "idle"
    created_at: datetime = Field(default_factory=_utc_now)
    updated_at: datetime = Field(default_factory=_utc_now)


# ---------------------------------------------------------------------------
# v5.0 Per-User Audio Sandbox Pool, QA Reports & Bidirectional Mirror Sync
# ---------------------------------------------------------------------------


SandboxLifecycleStatus = Literal["starting", "running", "idle", "stopped"]


class SandboxStatus(BaseModel):
    sandbox_id: str
    user_id: str
    status: SandboxLifecycleStatus = "stopped"
    active_episode_id: str | None = None
    active_count: int = 0
    max_concurrent: int = 12
    cpu_limit: float = 2.0
    memory_limit_mb: int = 2048
    disk_used_mb: float = 0.0
    disk_quota_mb: int = 10240
    backend: str = "docker"
    last_active_at: datetime | None = None


class AudioQAIssue(BaseModel):
    code: str
    severity: Literal["warning", "error"] = "error"
    detail: str
    suggested_fix: str = ""


class AudioQAReport(BaseModel):
    report_id: str
    episode_id: str | None = None
    asset_id: str | None = None
    node_id: str | None = None
    passed: bool = True
    lufs: float | None = None
    true_peak_dbtp: float | None = None
    duration_sec: float | None = None
    asr_text: str | None = None
    cer_ratio: float | None = None
    issues: list[AudioQAIssue] = Field(default_factory=list)
    auto_fix_attempts: int = 0
    created_at: datetime = Field(default_factory=_utc_now)


class WorkspaceApplyResult(BaseModel):
    ok: bool = True
    new_revision: int = 1
    snapshot_id: str | None = None
    changed_node_ids: list[str] = Field(default_factory=list)
    changed_clip_ids: list[str] = Field(default_factory=list)
    created_asset_ids: list[str] = Field(default_factory=list)
    conflicts: list[dict[str, Any]] = Field(default_factory=list)
    locked_violations: list[dict[str, Any]] = Field(default_factory=list)
    validation_errors: list[str] = Field(default_factory=list)
    plan_md: str | None = None
