from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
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
        plugin_secret_key="test-strong-secret-key-for-rbac-suite-123456",
    )
    base.update(overrides)
    return Settings(**base)


async def test_strict_mode_refuses_default_secret_in_production(tmp_path: Path) -> None:
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    weak_settings = _make_settings(
        tmp_path,
        "weak.db",
        app_env="production",
        plugin_secret_key="dev-change-me-in-production",
    )
    with pytest.raises(RuntimeError, match="PLUGIN_SECRET_KEY"):
        create_app(
            settings=weak_settings,
            storage=InMemoryStorageService(),
            limiter=InMemoryConcurrencyLimiter(),
        )

    strong_settings = _make_settings(
        tmp_path,
        "strong.db",
        app_env="production",
        plugin_secret_key="super-strong-prod-secret-value-at-least-32-chars",
    )
    app = create_app(
        settings=strong_settings,
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )
    async with app.router.lifespan_context(app):
        assert app.state.settings.effective_auth_mode() == "strict"


async def test_cookie_secure_flag_respected(tmp_path: Path) -> None:
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    for flag, expected_secure in ((False, False), (True, True)):
        app = create_app(
            settings=_make_settings(tmp_path, f"cookie_{flag}.db", cookie_secure=flag),
            storage=InMemoryStorageService(),
            limiter=InMemoryConcurrencyLimiter(),
        )
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
                r = await client.post(
                    "/api/v1/auth/setup-admin",
                    json={"username": "admin", "password": "password123", "display_name": "管理员"},
                )
                assert r.status_code == 201
                set_cookie = r.headers.get("set-cookie", "")
                has_secure = "secure" in {p.strip().lower() for p in set_cookie.split(";")}
                assert has_secure is expected_secure, f"cookie_secure={flag}, header={set_cookie!r}"


async def test_route_level_rbac_and_job_isolation(tmp_path: Path) -> None:
    from app.main import create_app
    from app.models.tables import AsyncJobRow
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    app = create_app(
        settings=_make_settings(tmp_path, "rbac.db"),
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            # 1) Anonymous requests blocked on business routers
            assert (await client.get("/api/v1/jobs")).status_code == 401
            assert (await client.post("/api/v1/plugins/invoke/llm", json={"messages": []})).status_code == 401
            assert (await client.get("/api/v1/projects")).status_code == 401
            assert (await client.get("/api/v1/prompts/skills")).status_code == 401

            # Webhook bypasses JWT guard (reaches HMAC check, NOT "Authentication required")
            wh = await client.post("/api/v1/plugins/webhooks/mock-tts", json={"job_id": "x"})
            assert "Authentication required" not in wh.text

            # 2) Bootstrap admin + project + episode + viewer/reviewer users
            setup = await client.post(
                "/api/v1/auth/setup-admin",
                json={"username": "boss", "password": "boss_password_123", "display_name": "总编"},
            )
            assert setup.status_code == 201
            admin_hdr = {"Authorization": f"Bearer {setup.json()['access_token']}"}
            client.cookies.clear()

            proj_a = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "项目A", "mode": "radio_drama"},
                    headers=admin_hdr,
                )
            ).json()
            ep_a_id = proj_a["episodes"][0]["episode_id"]

            iso_grp = (
                await client.post(
                    "/api/v1/auth/groups",
                    json={"name": "绝密制作组"},
                    headers=admin_hdr,
                )
            ).json()
            proj_b = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "项目B（隔离）", "mode": "audiobook", "group_id": iso_grp["group_id"]},
                    headers=admin_hdr,
                )
            ).json()

            # Create reviewer_1 system user & member user assigned as project viewer on A
            rev_u = (
                await client.post(
                    "/api/v1/auth/users",
                    json={
                        "username": "rev1",
                        "password": "rev1_password_123",
                        "display_name": "初审员",
                        "role": "reviewer_1",
                    },
                    headers=admin_hdr,
                )
            ).json()
            viewer_u = (
                await client.post(
                    "/api/v1/auth/users",
                    json={
                        "username": "guest",
                        "password": "guest_password_123",
                        "display_name": "旁听嘉宾",
                        "role": "member",
                    },
                    headers=admin_hdr,
                )
            ).json()
            await client.post(
                f"/api/v1/projects/{proj_a['project_id']}/members",
                json={"user_id": viewer_u["user_id"], "project_role": "viewer"},
                headers=admin_hdr,
            )

            # Seed two jobs: one in proj_a (visible to viewer) and one in proj_b (isolated)
            async with app.state.session_factory() as session:
                session.add(
                    AsyncJobRow(
                        job_id="job-proj-a",
                        job_type="render",
                        project_id=proj_a["project_id"],
                        episode_id=ep_a_id,
                        status="succeeded",
                        progress_pct=100,
                        created_by=setup.json()["user"]["user_id"],
                    )
                )
                session.add(
                    AsyncJobRow(
                        job_id="job-proj-b",
                        job_type="render",
                        project_id=proj_b["project_id"],
                        episode_id=proj_b["episodes"][0]["episode_id"],
                        status="succeeded",
                        progress_pct=100,
                        created_by=setup.json()["user"]["user_id"],
                    )
                )
                await session.commit()

            skills = (await client.get("/api/v1/prompts/skills", headers=admin_hdr)).json()
            builtin_skill_id = next(s["skill_id"] for s in skills if s.get("is_builtin"))

            # Login as reviewer_1 & viewer
            rev_tok = (
                await client.post("/api/v1/auth/login", json={"username": "rev1", "password": "rev1_password_123"})
            ).json()["access_token"]
            rev_hdr = {"Authorization": f"Bearer {rev_tok}"}
            client.cookies.clear()

            viewer_tok = (
                await client.post("/api/v1/auth/login", json={"username": "guest", "password": "guest_password_123"})
            ).json()["access_token"]
            viewer_hdr = {"Authorization": f"Bearer {viewer_tok}"}
            client.cookies.clear()

            # 3) reviewer_1 blocked on write/billing endpoints
            assert (
                await client.post(
                    "/api/v1/plugins/invoke/llm",
                    json={"messages": [{"role": "user", "content": "hi"}]},
                    headers=rev_hdr,
                )
            ).status_code == 403
            assert (
                await client.post(
                    "/api/v1/plugins/pipeline/synthesize",
                    json={"tts_request": {"text": "test"}},
                    headers=rev_hdr,
                )
            ).status_code == 403
            assert (
                await client.post(
                    f"/api/v1/episodes/{ep_a_id}/quick-produce",
                    json={"raw_text": "旁白：测试"},
                    headers=rev_hdr,
                )
            ).status_code == 403
            assert (
                await client.post(
                    f"/api/v1/episodes/{ep_a_id}/script/segment",
                    json={"raw_text": "旁白：测试"},
                    headers=rev_hdr,
                )
            ).status_code == 403
            assert (
                await client.post(
                    "/api/v1/media/ingest",
                    json={"name": "hack", "audio_b64": "AAAA"},
                    headers=rev_hdr,
                )
            ).status_code == 403
            assert (
                await client.post(
                    f"/api/v1/render/episodes/{ep_a_id}/clock-fit",
                    json={"target_duration_s": 60},
                    headers=rev_hdr,
                )
            ).status_code == 403
            assert (
                await client.post(
                    "/api/v1/prompts/skills",
                    json={"name": "sys-hack", "content_md": "x", "scope_type": "system"},
                    headers=rev_hdr,
                )
            ).status_code == 403
            assert (
                await client.patch(
                    f"/api/v1/prompts/skills/{builtin_skill_id}",
                    json={"name": "tampered"},
                    headers=rev_hdr,
                )
            ).status_code == 403

            # 4) viewer (project role) CAN read project A & episode A, but CANNOT write, download delivery pkg, or view job-proj-b
            assert (await client.get(f"/api/v1/projects/{proj_a['project_id']}", headers=viewer_hdr)).status_code == 200
            assert (await client.get(f"/api/v1/episodes/{ep_a_id}/script", headers=viewer_hdr)).status_code == 200
            assert (await client.get(f"/api/v1/projects/{proj_b['project_id']}", headers=viewer_hdr)).status_code == 403
            assert (
                await client.post(
                    f"/api/v1/episodes/{ep_a_id}/quick-produce",
                    json={"raw_text": "旁白：越权"},
                    headers=viewer_hdr,
                )
            ).status_code == 403
            assert (
                await client.post(
                    f"/api/v1/episodes/{ep_a_id}/script/segment",
                    json={"raw_text": "旁白：越权"},
                    headers=viewer_hdr,
                )
            ).status_code == 403
            assert (
                await client.post(
                    f"/api/v1/render/episodes/{ep_a_id}/delivery-package",
                    headers=viewer_hdr,
                )
            ).status_code == 403
            assert (
                await client.get(
                    f"/api/v1/render/episodes/{ep_a_id}/delivery-package/dlv-fake",
                    headers=viewer_hdr,
                )
            ).status_code == 403
            assert (
                await client.patch(
                    f"/api/v1/prompts/skills/{builtin_skill_id}",
                    json={"name": "viewer-tamper"},
                    headers=viewer_hdr,
                )
            ).status_code == 403

            viewer_jobs = (await client.get("/api/v1/jobs", headers=viewer_hdr)).json()
            viewer_job_ids = {j["job_id"] for j in viewer_jobs}
            assert "job-proj-a" in viewer_job_ids
            assert "job-proj-b" not in viewer_job_ids
            assert (await client.get("/api/v1/jobs/job-proj-b", headers=viewer_hdr)).status_code == 403
            assert rev_u["user_id"]


def test_alembic_0004_round_trip_sqlite(tmp_path: Path) -> None:
    db_path = tmp_path / "alembic_0004.db"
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
        assert res.returncode == 0, f"alembic {' '.join(args)} failed:\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}"

    _run("upgrade", "head")
    eng = create_engine(f"sqlite:///{db_path}")
    insp = inspect(eng)
    tables = set(insp.get_table_names())
    expected_tables = {
        "projects",
        "episodes",
        "episode_snapshots",
        "character_bibles",
        "media_assets",
        "plugin_configs",
        "effect_presets",
        "review_annotations",
        "plugin_usage_logs",
        "plugin_jobs",
        "render_jobs",
        "users",
        "audit_logs",
        "async_jobs",
        "system_prompts",
        "creation_skills",
        "quick_prompt_templates",
        "user_groups",
        "group_members",
        "project_members",
        "invite_tokens",
        "system_prompt_overrides",
        "user_preferences",
    }
    missing = expected_tables - tables
    assert not missing, f"Missing tables after alembic upgrade head: {missing}"
    assert "cover_s3_key" in {c["name"] for c in insp.get_columns("projects")}
    assert "radio_config_json" in {c["name"] for c in insp.get_columns("projects")}
    assert "version" in {c["name"] for c in insp.get_columns("episodes")}
    assert "visibility" in {c["name"] for c in insp.get_columns("media_assets")}
    assert "group_id" in {c["name"] for c in insp.get_columns("plugin_usage_logs")}
    eng.dispose()

    _run("downgrade", "0003_security_jobs_pgvector")
    eng2 = create_engine(f"sqlite:///{db_path}")
    insp2 = inspect(eng2)
    assert "user_groups" not in set(insp2.get_table_names())
    assert "system_prompts" not in set(insp2.get_table_names())
    eng2.dispose()

    _run("upgrade", "head")
    eng3 = create_engine(f"sqlite:///{db_path}")
    insp3 = inspect(eng3)
    assert expected_tables <= set(insp3.get_table_names())
    eng3.dispose()


async def test_single_user_logout_stays_logged_out_until_login_or_reenter(tmp_path: Path) -> None:
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    app = create_app(
        settings=_make_settings(
            tmp_path,
            "single_logout.db",
            auth_mode="single_user",
            auto_seed_default_admin=True,
        ),
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            # 1) Initially single_user mode auto-authenticates as usr-admin-seed
            me0 = await client.get("/api/v1/auth/me")
            assert me0.status_code == 200
            assert me0.json()["user_id"] == "usr-admin-seed"

            # Create a regular non-admin member while signed in as admin
            member = await client.post(
                "/api/v1/auth/users",
                json={
                    "username": "editor1",
                    "password": "editor1_password_123",
                    "display_name": "剪辑师甲",
                    "role": "member",
                },
            )
            assert member.status_code == 201

            # 2) Explicit logout sets vox_logged_out=1 and prevents ghost admin revival
            lo = await client.post("/api/v1/auth/logout")
            assert lo.status_code == 200
            assert lo.cookies.get("vox_logged_out") == "1"

            assert (await client.get("/api/v1/auth/me")).status_code == 401
            assert (await client.get("/api/v1/projects")).status_code == 401

            # 3) Explicit re-entry clears vox_logged_out and restores single_user admin
            reenter = await client.post("/api/v1/auth/enter-single-user")
            assert reenter.status_code == 200
            assert reenter.json()["user"]["user_id"] == "usr-admin-seed"
            me_back = await client.get("/api/v1/auth/me")
            assert me_back.status_code == 200
            assert me_back.json()["user_id"] == "usr-admin-seed"

            # 4) Logout again, then sign in as non-admin member -> stays that member
            await client.post("/api/v1/auth/logout")
            assert (await client.get("/api/v1/auth/me")).status_code == 401

            login = await client.post(
                "/api/v1/auth/login",
                json={"username": "editor1", "password": "editor1_password_123"},
            )
            assert login.status_code == 200
            me_member = await client.get("/api/v1/auth/me")
            assert me_member.status_code == 200
            assert me_member.json()["username"] == "editor1"
            assert me_member.json()["is_system_admin"] is False

