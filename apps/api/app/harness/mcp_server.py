"""Standard MCP (Model Context Protocol) JSON-RPC 2.0 adapter exposing the 10 director tools."""
from __future__ import annotations

import copy
import json
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.security import (
    PROJECT_EDIT_ROLES,
    AuthenticatedUser,
    require_episode_access,
    require_project_access,
)
from ..models.tables import AgentApprovalRow, AgentMessageRow, AgentSessionRow
from .tools import TOOL_SPECS, evaluate_approval_requirement, execute_tool
from .atomic_tools import ATOMIC_TOOL_MAP, ATOMIC_TOOL_SPECS, execute_atomic_tool


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def handle_mcp_request(
    payload: dict[str, Any],
    *,
    session: AsyncSession,
    app_state: Any,
    user: AuthenticatedUser | None,
) -> dict[str, Any]:
    """Handle JSON-RPC 2.0 MCP methods: initialize, tools/list, tools/call."""
    rpc_id = payload.get("id")
    method = str(payload.get("method") or "")
    params = dict(payload.get("params") or {})

    if method == "initialize":
        return {
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "protocolVersion": "2024-11-05",
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": "voxstudio-director-mcp", "version": "3.0.1"},
            },
        }

    if method in {"notifications/initialized", "ping"}:
        return {"jsonrpc": "2.0", "id": rpc_id, "result": {}}

    if method == "tools/list":
        expose_atomic = bool(
            params.get("include_atomic")
            or getattr(getattr(app_state, "settings", None), "sandbox_expose_mcp", False)
        )
        specs = list(TOOL_SPECS) + (list(ATOMIC_TOOL_SPECS) if expose_atomic else [])
        tools_out: list[dict[str, Any]] = []
        for t in specs:
            schema = copy.deepcopy(t.parameters_schema)
            if t.requires_approval or t.name in {"apply_to_studio", "vox_ai"}:
                props = dict(schema.get("properties") or {})
                props["confirm"] = {
                    "type": "boolean",
                    "default": False,
                    "description": "高风险或付费操作确认参数。默认 false 将创建网页审批卡并暂停执行；用户明确授权后传 true 方可直接放行。",
                }
                schema["properties"] = props
            tools_out.append(
                {
                    "name": t.name,
                    "description": f"[{t.risk}] {t.title}：{t.description}",
                    "inputSchema": schema,
                }
            )
        return {
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {"tools": tools_out},
        }

    if method == "tools/call":
        name = str(params.get("name") or "")
        arguments = dict(params.get("arguments") or {})
        confirm = bool(arguments.pop("confirm", False))
        ep_id = str(arguments.get("episode_id") or "").strip() or None
        proj_id = str(arguments.get("project_id") or "").strip() or None
        sel_ids = arguments.get("selected_node_ids")

        try:
            if name in ATOMIC_TOOL_MAP:
                if name in {"apply_to_studio", "vox_ai"} and not confirm:
                    is_sfx_search = name == "vox_ai" and str(arguments.get("action") or "") == "sfx_search"
                    if not is_sfx_search:
                        return {
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": {
                                "content": [{
                                    "type": "text",
                                    "text": json.dumps({
                                        "ok": False,
                                        "status": "approval_required",
                                        "requires_approval": True,
                                        "message": "该原子操作涉及付费生成或正式落库，请在用户确认后传 confirm: true 重试。",
                                    }, ensure_ascii=False),
                                }],
                                "isError": False,
                            },
                        }
                res = await execute_atomic_tool(
                    name,
                    arguments,
                    session=session,
                    app_state=app_state,
                    user=user,
                    session_id=str(arguments.get("session_id") or "mcp-session"),
                    episode_id=ep_id,
                    approved=confirm,
                )
                return {
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": {
                        "content": [{"type": "text", "text": json.dumps(res, ensure_ascii=False)}],
                        "isError": not bool(res.get("ok", True)),
                    },
                }

            must_approve, ap_title, ap_summary, ap_cost = await evaluate_approval_requirement(
                session,
                tool_name=name,
                arguments=arguments,
                episode_id=ep_id,
                selected_node_ids=list(sel_ids) if isinstance(sel_ids, list) else None,
                session_mode="execute",
            )
            if must_approve and not confirm:
                # Enforce RBAC before persisting any pending approval card
                resolved_proj_id = proj_id
                if ep_id:
                    ep_row, _ = await require_episode_access(
                        session,
                        ep_id,
                        user,
                        allowed_roles=PROJECT_EDIT_ROLES,
                    )
                    resolved_proj_id = resolved_proj_id or ep_row.project_id
                elif proj_id:
                    await require_project_access(
                        session,
                        proj_id,
                        user,
                        allowed_roles=PROJECT_EDIT_ROLES,
                    )

                ag_sess: AgentSessionRow | None = None
                if ep_id:
                    ag_sess = (
                        await session.execute(
                            select(AgentSessionRow)
                            .where(AgentSessionRow.episode_id == ep_id)
                            .order_by(AgentSessionRow.updated_at.desc())
                            .limit(1)
                        )
                    ).scalars().first()
                if ag_sess is None:
                    now = _utc_now()
                    ag_sess = AgentSessionRow(
                        session_id=f"asess-{uuid.uuid4().hex[:10]}",
                        project_id=resolved_proj_id,
                        episode_id=ep_id,
                        user_id=user.user_id if user else "mcp-client",
                        title="外部 MCP 审批",
                        mode="execute",
                        status="awaiting_approval",
                        created_at=now,
                        updated_at=now,
                    )
                    session.add(ag_sess)
                    await session.flush()

                now = _utc_now()
                ap_row = AgentApprovalRow(
                    approval_id=f"apr-{uuid.uuid4().hex[:10]}",
                    session_id=ag_sess.session_id,
                    tool_name=name,
                    title=ap_title,
                    summary=ap_summary,
                    arguments_json=arguments,
                    estimated_cost_json=ap_cost,
                    status="pending",
                    requested_by=user.user_id if user else "mcp-client",
                    created_at=now,
                )
                session.add(ap_row)
                await session.flush()
                ap_msg = AgentMessageRow(
                    message_id=f"amsg-{uuid.uuid4().hex[:10]}",
                    session_id=ag_sess.session_id,
                    parent_id=ag_sess.active_leaf_message_id,
                    role="assistant",
                    content=f"外部 MCP 请求执行「{ap_title}」，请在下方确认卡中点击确认执行或取消。",
                    selected_node_ids_json=list(sel_ids) if isinstance(sel_ids, list) else [],
                    tool_calls_json=[],
                    tool_result_json={"approval_ids": [ap_row.approval_id]},
                    changed_node_ids_json=[],
                    created_at=now,
                )
                session.add(ap_msg)
                await session.flush()
                ap_row.message_id = ap_msg.message_id
                ag_sess.active_leaf_message_id = ap_msg.message_id
                ag_sess.status = "awaiting_approval"
                ag_sess.updated_at = now
                session.add(ap_row)
                session.add(ag_sess)
                await session.commit()

                resp_obj = {
                    "ok": False,
                    "status": "approval_required",
                    "requires_approval": True,
                    "approval_id": ap_row.approval_id,
                    "session_id": ag_sess.session_id,
                    "title": ap_title,
                    "summary": ap_summary,
                    "estimated_cost": ap_cost,
                    "message": "该操作涉及付费生成或覆盖风险，已生成网页审批卡，请到 VoxStudio 画布右侧「AI 副导演」点击确认执行，或在用户明确授权后传 confirm: true 重试。",
                }
                return {
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": {
                        "content": [{"type": "text", "text": json.dumps(resp_obj, ensure_ascii=False)}],
                        "isError": False,
                    },
                }

            res = await execute_tool(
                name,
                arguments,
                session=session,
                app_state=app_state,
                user=user,
                project_id=proj_id,
                episode_id=ep_id,
                selected_node_ids=list(sel_ids) if isinstance(sel_ids, list) else None,
                approved=confirm,
            )
            return {
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "content": [{"type": "text", "text": json.dumps(res, ensure_ascii=False)}],
                    "isError": not bool(res.get("ok", True)),
                },
            }
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "content": [{"type": "text", "text": str(exc)}],
                    "isError": True,
                },
            }

    return {
        "jsonrpc": "2.0",
        "id": rpc_id,
        "error": {"code": -32601, "message": f"Method '{method}' not found"},
    }
