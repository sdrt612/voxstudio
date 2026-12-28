from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import httpx
from sqlalchemy import create_engine, inspect


def _make_settings(tmp_path: Path, db_name: str, **overrides):
    from app.core.config import Settings

    base = dict(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / db_name}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=True,
        auth_mode="strict",
        auto_seed_default_admin=False,
        plugin_secret_key="test-strong-v3-secret-key-for-agent-harness-123456",
    )
    base.update(overrides)
    return Settings(**base)


def _parse_sse(body: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    for block in body.split("\n\n"):
        block = block.strip()
        if not block:
            continue
        evt = "message"
        data_lines: list[str] = []
        for line in block.splitlines():
            if line.startswith("event:"):
                evt = line[6:].strip()
            elif line.startswith("data:"):
                data_lines.append(line[5:].strip())
        if data_lines:
            events.append((evt, json.loads("\n".join(data_lines))))
    return events


def test_alembic_0005_round_trip_sqlite(tmp_path: Path) -> None:
    db_path = tmp_path / "alembic_0005.db"
    env = os.environ.copy()
    env["DATABASE_URL"] = f"sqlite+aiosqlite:///{db_path}"
    api_dir = Path(__file__).resolve().parent.parent / "apps" / "api"

    def _run(*args: str) -> None:
        res = subprocess.run(
            [sys.executable, "-m", "alembic", *args],
            cwd=str(api_dir),
            env=env,
            capture_output=True,
            text=True,
        )
        assert res.returncode == 0, f"alembic {' '.join(args)} failed:\n{res.stdout}\n{res.stderr}"

    _run("upgrade", "head")
    eng = create_engine(f"sqlite:///{db_path}")
    insp = inspect(eng)
    tables = set(insp.get_table_names())
    assert {"agent_sessions", "agent_messages", "agent_approvals"} <= tables
    assert "parent_id" in {c["name"] for c in insp.get_columns("agent_messages")}
    assert "undo_snapshot_id" in {c["name"] for c in insp.get_columns("agent_messages")}
    eng.dispose()

    _run("downgrade", "0004_prompts_rbac_and_prefs")
    eng2 = create_engine(f"sqlite:///{db_path}")
    tables2 = set(inspect(eng2).get_table_names())
    assert "agent_sessions" not in tables2
    eng2.dispose()

    _run("upgrade", "head")
    eng3 = create_engine(f"sqlite:///{db_path}")
    assert {"agent_sessions", "agent_messages", "agent_approvals"} <= set(inspect(eng3).get_table_names())
    eng3.dispose()


async def test_all_business_routes_require_auth_in_strict_mode(tmp_path: Path) -> None:
    """Auto-traversal regression check: every mounted business route rejects anonymous calls with 401."""
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    app = create_app(
        settings=_make_settings(tmp_path, "route_audit.db"),
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )
    exempt_prefixes = (
        "/health",
        "/openapi.json",
        "/docs",
        "/redoc",
        "/api/v1/auth/status",
        "/api/v1/auth/setup-admin",
        "/api/v1/auth/login",
        "/api/v1/auth/refresh",
        "/api/v1/auth/logout",
        "/api/v1/auth/me",
        "/api/v1/auth/enter-single-user",
        "/api/v1/auth/oidc/callback",
        "/api/v1/auth/invites/",
        "/api/v1/plugins/webhooks/",
    )

    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            checked = 0
            leaks: list[str] = []
            paths = app.openapi()["paths"]
            for path, methods_map in sorted(paths.items()):
                if any(path.startswith(p) for p in exempt_prefixes):
                    continue
                sample_path = path
                for param in ("project_id", "episode_id", "snapshot_id", "character_id", "asset_id", "plugin_id", "job_id", "annotation_id", "preset_id", "node_id", "line_id", "scene_id", "prompt_key", "skill_id", "template_id", "user_id", "group_id", "delivery_id", "session_id", "approval_id", "capability", "s3_key"):
                    sample_path = sample_path.replace(f"{{{param}:path}}", "x").replace(f"{{{param}}}", "x")
                for method_low in sorted(methods_map.keys()):
                    method = method_low.upper()
                    if method in {"HEAD", "OPTIONS"}:
                        continue
                    resp = await client.request(method, sample_path, json={} if method in {"POST", "PUT", "PATCH"} else None)
                    checked += 1
                    if resp.status_code != 401:
                        leaks.append(f"{method} {path} -> {resp.status_code}")
            assert checked >= 100, f"Expected >=100 checked operations, got {checked}"
            assert not leaks, f"Routes missing 401 auth gate in strict mode:\n" + "\n".join(leaks)


async def test_v3_agent_harness_full_lifecycle(tmp_path: Path) -> None:
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    app = create_app(
        settings=_make_settings(tmp_path, "agent_v3.db"),
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            # Bootstrap admin
            setup = await client.post(
                "/api/v1/auth/setup-admin",
                json={"username": "director", "password": "director_password_123", "display_name": "陈导"},
            )
            assert setup.status_code == 201
            hdr = {"Authorization": f"Bearer {setup.json()['access_token']}"}
            client.cookies.clear()

            # 1) Tools catalog has exactly 10 core tools (5 read + 5 write/controlled)
            tools = (await client.get("/api/v1/agent/tools", headers=hdr)).json()
            assert len(tools) == 10
            assert sum(1 for t in tools if t["risk"] == "read") == 5
            assert sum(1 for t in tools if t["risk"] != "read") == 5

            # 2) Studio Home one-sentence quick-start creates project + episode + canvas + session
            qs = await client.post(
                "/api/v1/agent/quick-start",
                json={"prompt": "陈默：雨夜里这座老钟表铺有点古怪。\n林夏：门锁是从里面反锁的。"},
                headers=hdr,
            )
            assert qs.status_code == 201, qs.text
            qdata = qs.json()
            ep_id = qdata["episode_id"]
            proj_id = qdata["project_id"]
            sess_id = qdata["session_id"]
            assert "/canvas?" in qdata["canvas_url"]

            canvas_before = (await client.get(f"/api/v1/episodes/{ep_id}/canvas", headers=hdr)).json()
            take_nodes = [n for n in canvas_before["nodes"] if n["type"] == "take_compare_node"]
            assert len(take_nodes) >= 2
            locked_node_id = take_nodes[0]["id"]
            unlocked_node_id = take_nodes[1]["id"]
            orig_locked_emotion = take_nodes[0]["data"].get("emotion_tag")

            # Lock first take node to verify hard backend protection
            for n in canvas_before["nodes"]:
                if n["id"] == locked_node_id:
                    n["locked"] = True
            put_c = await client.put(f"/api/v1/episodes/{ep_id}/canvas", json=canvas_before, headers=hdr)
            assert put_c.status_code == 200

            # 3) Plan mode: zero mutations, emits plan card
            plan_resp = await client.post(
                f"/api/v1/agent/sessions/{sess_id}/messages",
                json={
                    "content": "这段语气压低一点，加远处警笛声",
                    "selected_node_ids": [locked_node_id, unlocked_node_id],
                    "mode": "plan",
                },
                headers=hdr,
            )
            assert plan_resp.status_code == 200
            plan_evts = _parse_sse(plan_resp.text)
            assert not any(e == "canvas_patch" for e, _ in plan_evts)
            assert any(
                e == "tool_result" and d.get("result", {}).get("card_type") == "plan_card"
                for e, d in plan_evts
            )

            # 4) Execute mode: patches unlocked node, adds SFX, SKIPS locked node, saves undo snapshot
            exec_resp = await client.post(
                f"/api/v1/agent/sessions/{sess_id}/messages",
                json={
                    "content": "语气压低一点，加远处警笛声",
                    "selected_node_ids": [locked_node_id, unlocked_node_id],
                    "mode": "execute",
                },
                headers=hdr,
            )
            assert exec_resp.status_code == 200
            exec_evts = _parse_sse(exec_resp.text)
            patch_evt = next(d for e, d in exec_evts if e == "canvas_patch")
            assert unlocked_node_id in patch_evt["changed_node_ids"]
            assert locked_node_id in patch_evt["skipped_locked"]
            assert locked_node_id not in patch_evt["changed_node_ids"]
            assistant_msg = next(d for e, d in exec_evts if e == "assistant_message")
            assert assistant_msg["undo_snapshot_id"]

            canvas_after = (await client.get(f"/api/v1/episodes/{ep_id}/canvas", headers=hdr)).json()
            after_map = {n["id"]: n for n in canvas_after["nodes"]}
            assert after_map[locked_node_id]["data"].get("emotion_tag") == orig_locked_emotion
            assert after_map[unlocked_node_id]["data"].get("emotion_tag") == "calm"
            assert any(n["type"] == "music_sfx_node" and "警笛" in str(n["data"].get("label")) for n in canvas_after["nodes"])

            # Undo restores pre-patch state cleanly
            undo = await client.post(
                f"/api/v1/agent/sessions/{sess_id}/undo",
                json={"message_id": assistant_msg["message_id"]},
                headers=hdr,
            )
            assert undo.status_code == 200
            canvas_undone = (await client.get(f"/api/v1/episodes/{ep_id}/canvas", headers=hdr)).json()
            assert not any("node-sfx-ai-" in n["id"] for n in canvas_undone["nodes"])

            # 5) Batch/Multi-take synthesis pauses with approval card -> approve dispatches async job
            synth_resp = await client.post(
                f"/api/v1/agent/sessions/{sess_id}/messages",
                json={
                    "content": "给选中卡片出两版盲听",
                    "selected_node_ids": [locked_node_id, unlocked_node_id],
                    "mode": "execute",
                },
                headers=hdr,
            )
            synth_evts = _parse_sse(synth_resp.text)
            ap_evt = next(d for e, d in synth_evts if e == "approval_required")
            assert ap_evt["tool_name"] == "run_audio_synthesis"
            assert locked_node_id in ap_evt["estimated_cost"]["locked_skipped"]

            decide = await client.post(
                f"/api/v1/agent/approvals/{ap_evt['approval_id']}/decide",
                json={"decision": "approve"},
                headers=hdr,
            )
            assert decide.status_code == 200
            dec_data = decide.json()
            assert dec_data["approval"]["status"] == "executed"
            assert dec_data["active_jobs"]

            # 6) Sync canvas to timeline pauses with approval card -> approve runs incremental diff
            sync_resp = await client.post(
                f"/api/v1/agent/sessions/{sess_id}/messages",
                json={"content": "增量同步画布至时间轴", "mode": "execute"},
                headers=hdr,
            )
            sync_ap = next(d for e, d in _parse_sse(sync_resp.text) if e == "approval_required")
            assert sync_ap["tool_name"] == "sync_canvas_to_timeline"
            sync_dec = await client.post(
                f"/api/v1/agent/approvals/{sync_ap['approval_id']}/decide",
                json={"decision": "approve"},
                headers=hdr,
            )
            assert sync_dec.status_code == 200
            assert sync_dec.json()["approval"]["status"] == "executed"

            # 7) Tree branching fork retry preserves both branches
            detail = (await client.get(f"/api/v1/agent/sessions/{sess_id}", headers=hdr)).json()
            root_msg_id = detail["messages"][0]["message_id"]
            fork = await client.post(
                f"/api/v1/agent/sessions/{sess_id}/fork",
                json={"message_id": root_msg_id},
                headers=hdr,
            )
            assert fork.status_code == 200
            alt_resp = await client.post(
                f"/api/v1/agent/sessions/{sess_id}/messages",
                json={"content": "检查本集缺音和锁定节点状态", "mode": "plan"},
                headers=hdr,
            )
            assert alt_resp.status_code == 200
            detail2 = (await client.get(f"/api/v1/agent/sessions/{sess_id}", headers=hdr)).json()
            assert len(detail2["messages"]) > len(detail2["branch_messages"])
            assert detail2["branch_messages"][0]["message_id"] == root_msg_id

            # 8) MCP JSON-RPC 2.0 endpoint works
            mcp_init = (await client.post("/api/v1/agent/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize"}, headers=hdr)).json()
            assert mcp_init["result"]["serverInfo"]["name"] == "voxstudio-director-mcp"
            mcp_list = (await client.post("/api/v1/agent/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, headers=hdr)).json()
            assert len(mcp_list["result"]["tools"]) == 10
            mcp_call = (
                await client.post(
                    "/api/v1/agent/mcp",
                    json={"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "inspect_episode_state", "arguments": {"episode_id": ep_id}}},
                    headers=hdr,
                )
            ).json()
            assert mcp_call["result"]["isError"] is False

            # 9) RBAC: viewer cannot execute Agent write mode or mutate via MCP
            viewer_u = (
                await client.post(
                    "/api/v1/auth/users",
                    json={"username": "obs", "password": "obs_password_123", "display_name": "审片旁听", "role": "member"},
                    headers=hdr,
                )
            ).json()
            await client.post(
                f"/api/v1/projects/{proj_id}/members",
                json={"user_id": viewer_u["user_id"], "project_role": "viewer"},
                headers=hdr,
            )
            v_tok = (await client.post("/api/v1/auth/login", json={"username": "obs", "password": "obs_password_123"})).json()["access_token"]
            v_hdr = {"Authorization": f"Bearer {v_tok}"}
            client.cookies.clear()

            # Viewer cannot run execute mode in session
            v_exec = await client.post(
                f"/api/v1/agent/sessions/{sess_id}/messages",
                json={"content": "改情绪", "mode": "execute"},
                headers=v_hdr,
            )
            assert v_exec.status_code == 403

            # Viewer cannot call patch_canvas_nodes via MCP
            v_mcp = (
                await client.post(
                    "/api/v1/agent/mcp",
                    json={
                        "jsonrpc": "2.0",
                        "id": 9,
                        "method": "tools/call",
                        "params": {
                            "name": "patch_canvas_nodes",
                            "arguments": {"episode_id": ep_id, "operations": [{"op": "add_sticky", "label": "hack"}]},
                        },
                    },
                    headers=v_hdr,
                )
            ).json()
            assert v_mcp["result"]["isError"] is True
