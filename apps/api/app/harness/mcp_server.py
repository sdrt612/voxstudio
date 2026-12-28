"""Standard MCP (Model Context Protocol) JSON-RPC 2.0 adapter exposing the 10 director tools."""
from __future__ import annotations

import json
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from ..core.security import AuthenticatedUser
from .tools import TOOL_SPECS, execute_tool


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
                "serverInfo": {"name": "voxstudio-director-mcp", "version": "3.0.0"},
            },
        }

    if method in {"notifications/initialized", "ping"}:
        return {"jsonrpc": "2.0", "id": rpc_id, "result": {}}

    if method == "tools/list":
        return {
            "jsonrpc": "2.0",
            "id": rpc_id,
            "result": {
                "tools": [
                    {
                        "name": t.name,
                        "description": f"[{t.risk}] {t.title}：{t.description}",
                        "inputSchema": t.parameters_schema,
                    }
                    for t in TOOL_SPECS
                ]
            },
        }

    if method == "tools/call":
        name = str(params.get("name") or "")
        arguments = dict(params.get("arguments") or {})
        try:
            res = await execute_tool(
                name,
                arguments,
                session=session,
                app_state=app_state,
                user=user,
                project_id=arguments.get("project_id"),
                episode_id=arguments.get("episode_id"),
                selected_node_ids=arguments.get("selected_node_ids"),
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
