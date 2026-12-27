from __future__ import annotations

from pathlib import Path

import httpx


async def test_private_cloud_auth_collab_locks_isolation_and_scopes(tmp_path: Path) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'private_cloud.db'}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=True,
        auth_mode="strict",
        auto_seed_default_admin=False,
    )
    app = create_app(
        settings=settings,
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # 1) Empty DB -> needs_setup=True; first-admin setup sets HttpOnly cookie
            st = (await client.get("/api/v1/auth/status")).json()
            assert st["auth_mode"] == "strict"
            assert st["needs_setup"] is True

            # Unauthenticated request blocked in strict mode
            assert (await client.get("/api/v1/projects")).status_code == 401

            setup = await client.post(
                "/api/v1/auth/setup-admin",
                json={"username": "boss", "password": "boss_password_123", "display_name": "制片主任"},
            )
            assert setup.status_code == 201, setup.text
            assert "vox_refresh_token" in setup.cookies
            admin_token = setup.json()["access_token"]
            admin_hdr = {"Authorization": f"Bearer {admin_token}"}

            # Second setup attempt rejected
            assert (
                await client.post(
                    "/api/v1/auth/setup-admin",
                    json={"username": "evil", "password": "evil_password_123", "display_name": "Evil"},
                )
            ).status_code == 409

            # Refresh rotates token via HttpOnly cookie
            ref = await client.post("/api/v1/auth/refresh")
            assert ref.status_code == 200
            assert ref.json()["access_token"]

            # 2) Create UserGroup + one-time intranet invite + accept
            grp = (
                await client.post(
                    "/api/v1/auth/groups",
                    json={"name": "交通台制作组", "monthly_ai_quota_usd": 50.0},
                    headers=admin_hdr,
                )
            ).json()
            grp_id = grp["group_id"]

            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "早高峰脱口秀", "mode": "radio_program", "group_id": grp_id},
                    headers=admin_hdr,
                )
            ).json()
            proj_id = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]

            inv = (
                await client.post(
                    "/api/v1/auth/invites",
                    json={
                        "group_id": grp_id,
                        "system_role": "member",
                        "project_id": proj_id,
                        "project_role": "editor",
                        "expires_hours": 24,
                    },
                    headers=admin_hdr,
                )
            ).json()
            tok = inv["token"]

            preview = (await client.get(f"/api/v1/auth/invites/{tok}")).json()
            assert preview["group_name"] == "交通台制作组"
            assert preview["used"] is False

            accepted = await client.post(
                f"/api/v1/auth/invites/{tok}/accept",
                json={"username": "zhangsan", "display_name": "张三", "password": "zs_password_123"},
            )
            assert accepted.status_code == 201, accepted.text
            editor_hdr = {"Authorization": f"Bearer {accepted.json()['access_token']}"}
            editor_id = accepted.json()["user"]["user_id"]

            # Invite cannot be reused
            assert (
                await client.post(
                    f"/api/v1/auth/invites/{tok}/accept",
                    json={"username": "lisi", "display_name": "李四", "password": "ls_password_123"},
                )
            ).status_code == 409

            # Create reviewer_1 account directly
            rev_u = (
                await client.post(
                    "/api/v1/auth/users",
                    json={
                        "username": "rev1",
                        "display_name": "初审老师",
                        "password": "rev1_password_123",
                        "role": "member",
                        "group_id": grp_id,
                    },
                    headers=admin_hdr,
                )
            ).json()
            await client.post(
                f"/api/v1/projects/{proj_id}/members",
                json={"user_id": rev_u["user_id"], "project_role": "reviewer_1"},
                headers=admin_hdr,
            )
            rev_login = await client.post(
                "/api/v1/auth/login",
                json={"username": "rev1", "password": "rev1_password_123"},
            )
            rev_hdr = {"Authorization": f"Bearer {rev_login.json()['access_token']}"}

            # 3) RBAC: editor cannot advance to final; reviewer_1 cannot edit script!
            assert (
                await client.post(
                    f"/api/v1/review/episodes/{ep_id}/advance-stage",
                    json={"target_stage": "final"},
                    headers=editor_hdr,
                )
            ).status_code == 403

            cur_script = await client.get(f"/api/v1/episodes/{ep_id}/script", headers=editor_hdr)
            assert cur_script.status_code == 200
            ep_ver = cur_script.headers["x-episode-version"]

            assert (
                await client.put(
                    f"/api/v1/episodes/{ep_id}/script",
                    json=cur_script.json(),
                    headers=rev_hdr,
                )
            ).status_code == 403

            # 4) Soft edit lock + Takeover safety snapshot + Optimistic Lock 409
            lk1 = (await client.post(f"/api/v1/episodes/{ep_id}/lock/acquire", headers=editor_hdr)).json()
            assert lk1["acquired"] is True and lk1["is_owner"] is True

            lk2 = (await client.post(f"/api/v1/episodes/{ep_id}/lock/acquire", headers=admin_hdr)).json()
            assert lk2["acquired"] is False and lk2["is_owner"] is False
            assert lk2["lock"]["display_name"] == "张三"

            take = (await client.post(f"/api/v1/episodes/{ep_id}/lock/takeover", headers=admin_hdr)).json()
            assert take["acquired"] is True
            assert take["safety_snapshot_id"] is not None

            # First save succeeds & bumps version; stale X-Expected-Version returns 409
            s1 = await client.put(
                f"/api/v1/episodes/{ep_id}/script",
                json=cur_script.json(),
                headers={**editor_hdr, "X-Expected-Version": ep_ver},
            )
            assert s1.status_code == 200
            s2 = await client.put(
                f"/api/v1/episodes/{ep_id}/script",
                json=cur_script.json(),
                headers={**editor_hdr, "X-Expected-Version": ep_ver},
            )
            assert s2.status_code == 409

            # 5) 4-layer scoped prompt resolution: project > user > group > system
            await client.put(
                "/api/v1/prompts/system/script_segment_radio_drama",
                json={"content": "USER_DEFAULT_PROMPT", "scope_type": "user"},
                headers=editor_hdr,
            )
            r_user = (
                await client.get(
                    f"/api/v1/prompts/system?project_id={proj_id}",
                    headers=editor_hdr,
                )
            ).json()
            drama_u = next(p for p in r_user if p["prompt_key"] == "script_segment_radio_drama")
            assert drama_u["content"] == "USER_DEFAULT_PROMPT"
            assert drama_u["effective_scope"] == "user"

            await client.put(
                "/api/v1/prompts/system/script_segment_radio_drama",
                json={"content": "PROJECT_OVERRIDE_PROMPT", "scope_type": "project", "scope_id": proj_id},
                headers=editor_hdr,
            )
            r_proj = (
                await client.get(
                    f"/api/v1/prompts/system?project_id={proj_id}",
                    headers=editor_hdr,
                )
            ).json()
            drama_p = next(p for p in r_proj if p["prompt_key"] == "script_segment_radio_drama")
            assert drama_p["content"] == "PROJECT_OVERRIDE_PROMPT"
            assert drama_p["effective_scope"] == "project"

            # Member cannot edit system-wide prompt
            assert (
                await client.put(
                    "/api/v1/prompts/system/script_segment_radio_drama",
                    json={"content": "HACKED", "scope_type": "system"},
                    headers=editor_hdr,
                )
            ).status_code == 403

            # 6) Personal preferences & keybindings cloud roaming
            await client.put(
                "/api/v1/auth/preferences",
                json={
                    "keybindings_preset": "premiere",
                    "keybindings": {"tool_blade": "KeyC"},
                    "editor_prefs": {"sidebar_expanded": False, "default_magnetic": True},
                },
                headers=editor_hdr,
            )
            prefs = (await client.get("/api/v1/auth/preferences", headers=editor_hdr)).json()
            assert prefs["keybindings_preset"] == "premiere"
            assert prefs["keybindings"]["tool_blade"] == "KeyC"
            assert prefs["user_id"] == editor_id

            # 7) Audit logs captured login, invite, takeover
            logs = (await client.get("/api/v1/auth/audit-logs", headers=admin_hdr)).json()
            actions = {l["action"] for l in logs}
            assert {"auth.setup_admin", "invite.create", "invite.accept", "episode.lock.takeover"} <= actions
