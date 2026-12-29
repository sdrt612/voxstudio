"""Phase B tests: Alembic 0007, sandbox pool limits/TTL, UDS proxy, mirror & 6-step atomic apply."""
from __future__ import annotations

import io
import json
import math
import shutil
import struct
import subprocess
import wave
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from httpx import ASGITransport, AsyncClient
from sqlalchemy import inspect, select

from app.core.config import Settings
from app.harness.sandbox_manager import build_docker_run_args
from app.harness.workspace_mirror import apply_workspace_to_studio, mirror_episode_to_workspace
from app.main import create_app
from app.models.tables import EpisodeRow, EpisodeSnapshotRow, SandboxInstanceRow


def _make_wav(freq: float = 440.0, dur_s: float = 1.0, sr: int = 48000, amp: float = 0.2) -> bytes:
    buf = io.BytesIO()
    n = int(sr * dur_s)
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(n):
            val = int(amp * 32767.0 * math.sin(2.0 * math.pi * freq * i / sr))
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))
    return buf.getvalue()


def test_alembic_0007_round_trip_sqlite(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_file = tmp_path / "mig_0007.db"
    monkeypatch.setenv("DATABASE_URL", f"sqlite+aiosqlite:///{db_file}")
    alembic_cfg = Config(str(Path("apps/api/alembic.ini").resolve()))
    alembic_cfg.set_main_option("script_location", str(Path("apps/api/alembic").resolve()))

    command.upgrade(alembic_cfg, "head")
    from sqlalchemy import create_engine

    eng = create_engine(f"sqlite:///{db_file}")
    insp = inspect(eng)
    ep_cols = {c["name"] for c in insp.get_columns("episodes")}
    assert "workspace_revision" in ep_cols
    assert "active_plan_md" in ep_cols
    assert "sandbox_instances" in set(insp.get_table_names())
    assert "audio_qa_reports" in set(insp.get_table_names())

    command.downgrade(alembic_cfg, "0006_asset_content_tags")
    insp2 = inspect(eng)
    ep_cols2 = {c["name"] for c in insp2.get_columns("episodes")}
    assert "workspace_revision" not in ep_cols2
    assert "sandbox_instances" not in set(insp2.get_table_names())
    assert "audio_qa_reports" not in set(insp2.get_table_names())
    eng.dispose()


def test_docker_run_args_hardened_isolation(tmp_path: Path) -> None:
    args = build_docker_run_args(
        container_name="voxsbx-test",
        image="voxstudio/audio-sandbox:v5",
        workspace_dir=tmp_path / "ws",
        sock_dir=tmp_path / "run",
        cpu_limit=2.0,
        memory_limit="2g",
    )
    joined = " ".join(args)
    assert "--network none" in joined
    assert "--read-only" in joined
    assert "--cap-drop ALL" in joined
    assert "--security-opt no-new-privileges:true" in joined
    assert "--pids-limit 128" in joined
    assert "--user 10001:10001" in joined


@pytest.mark.asyncio
async def test_sandbox_concurrency_limit_and_idle_eviction(tmp_path: Path) -> None:
    db_file = tmp_path / "sbx_pool.db"
    cfg = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{db_file}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=False,
        sandbox_enabled=True,
        sandbox_backend="local",
        sandbox_max_concurrent=2,
        sandbox_idle_ttl_seconds=60,
        sandbox_root_dir=str(tmp_path / "sandboxes"),
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        mgr = app.state.sandbox_manager
        async with app.state.session_factory() as session:
            await mgr.ensure_sandbox(session, "user-1")
            await mgr.ensure_sandbox(session, "user-2")
            # 3rd concurrent active user MUST be rejected with 429
            with pytest.raises(Exception) as exc_info:
                await mgr.ensure_sandbox(session, "user-3")
            assert getattr(exc_info.value, "status_code", None) == 429

            # Persist a workspace file for user-1, backdate last_active_at, verify reaper stops container & preserves file
            marker = mgr.workspace_dir("user-1") / "keep_me.txt"
            marker.write_text("persisted", encoding="utf-8")
            r1 = (
                await session.execute(
                    select(SandboxInstanceRow).where(SandboxInstanceRow.user_id == "user-1")
                )
            ).scalars().one()
            r1.last_active_at = datetime.now(UTC) - timedelta(seconds=120)
            session.add(r1)
            await session.commit()

            reaped = await mgr.reap_idle_sandboxes(session=session)
            assert reaped == 1
            assert marker.exists() and marker.read_text(encoding="utf-8") == "persisted"

            # Slot freed! user-3 can now acquire a sandbox
            r3 = await mgr.ensure_sandbox(session, "user-3")
            assert r3.status == "running"


@pytest.mark.asyncio
async def test_workspace_mirror_locked_block_conflict_and_take_preserve(tmp_path: Path) -> None:
    db_file = tmp_path / "mirror.db"
    cfg = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{db_file}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=False,
        sandbox_enabled=True,
        sandbox_backend="local",
        sandbox_root_dir=str(tmp_path / "sandboxes"),
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "镜像测试剧", "mode": "radio_drama"},
                )
            ).json()
            proj_id = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]

            # Seed original human Take 1 asset
            up1 = (
                await client.post(
                    "/api/v1/media/ingest/upload",
                    data={"name": "原声Take1", "kind": "dialogue_take", "project_id": proj_id},
                    files={"file": ("t1.wav", _make_wav(330.0, 0.8), "audio/wav")},
                )
            ).json()
            aid_t1 = up1["media_asset_id"]

            # Put canvas with 1 locked node + 1 unlocked dialogue node carrying Take 1
            canvas_init = {
                "episode_id": ep_id,
                "nodes": [
                    {
                        "id": "node-locked",
                        "type": "take_compare_node",
                        "position": {"x": 0, "y": 0},
                        "locked": True,
                        "data": {"title": "锁定节点", "text": "禁止AI改"},
                    },
                    {
                        "id": "node-open",
                        "type": "take_compare_node",
                        "position": {"x": 200, "y": 0},
                        "locked": False,
                        "data": {
                            "title": "开放节点",
                            "text": "你好世界",
                            "media_asset_id": aid_t1,
                            "active_take_id": "take-human-1",
                            "takes": [
                                {
                                    "take_id": "take-human-1",
                                    "plugin_id": "human-mic",
                                    "media_asset_id": aid_t1,
                                    "duration_ms": up1["duration_ms"],
                                }
                            ],
                        },
                    },
                ],
                "edges": [],
            }
            assert (await client.put(f"/api/v1/episodes/{ep_id}/canvas", json=canvas_init)).status_code == 200

            async with app.state.session_factory() as session:
                ep_dir = await mirror_episode_to_workspace(session, app.state, "usr-admin-seed", ep_id)
                assert (ep_dir / ".vox_state.json").exists()
                assert (ep_dir / "script.md").exists()
                assert (ep_dir / "cast.yaml").exists()
                assert (ep_dir / "canvas.json").exists()
                assert (ep_dir / "timeline.json").exists()
                assert (ep_dir / "plan.md").exists()
                assert (ep_dir / "assets" / "sfx_catalog_index.json").exists()

                # 1) Locked node hard-block check
                cg = json.loads((ep_dir / "canvas.json").read_text(encoding="utf-8"))
                for n in cg["nodes"]:
                    if n["id"] == "node-locked":
                        n["data"]["text"] = "AI试图篡改锁定节点"
                (ep_dir / "canvas.json").write_text(json.dumps(cg, ensure_ascii=False), encoding="utf-8")
                res_lock = await apply_workspace_to_studio(
                    session,
                    app.state,
                    user=None,
                    episode_id=ep_id,
                    workspace_ep_dir=ep_dir,
                    summary="尝试篡改锁卡",
                )
                assert not res_lock["ok"]
                assert res_lock["status_code"] == 403
                assert len(res_lock["locked_violations"]) >= 1

                # Restore locked node and write a brand-new WAV under outputs/ for node-open
                await mirror_episode_to_workspace(session, app.state, "usr-admin-seed", ep_id)
                (ep_dir / "outputs" / "ai_take2.wav").write_bytes(_make_wav(550.0, 0.9))
                cg2 = json.loads((ep_dir / "canvas.json").read_text(encoding="utf-8"))
                for n in cg2["nodes"]:
                    if n["id"] == "node-open":
                        n["data"]["media_asset_id"] = "outputs/ai_take2.wav"
                (ep_dir / "canvas.json").write_text(json.dumps(cg2, ensure_ascii=False), encoding="utf-8")

                # 2) Valid apply -> auto-ingest outputs/ai_take2.wav, preserve Take 1, create snapshot!
                res_ok = await apply_workspace_to_studio(
                    session,
                    app.state,
                    user=None,
                    episode_id=ep_id,
                    workspace_ep_dir=ep_dir,
                    summary="新增AI Take2",
                )
                assert res_ok["ok"], res_ok
                assert res_ok["snapshot_id"] is not None
                assert len(res_ok["created_asset_ids"]) == 1
                assert "node-open" in res_ok["changed_node_ids"]

                ep_after = await session.get(EpisodeRow, ep_id)
                open_node = next(n for n in ep_after.canvas_graph_json["nodes"] if n["id"] == "node-open")
                takes = open_node["data"]["takes"]
                assert len(takes) == 2
                assert takes[0]["take_id"] == "take-human-1"
                assert takes[0]["media_asset_id"] == aid_t1
                assert takes[1]["media_asset_id"] == res_ok["created_asset_ids"][0]

                snaps = (
                    await session.execute(
                        select(EpisodeSnapshotRow).where(EpisodeSnapshotRow.episode_id == ep_id)
                    )
                ).scalars().all()
                assert any("[agent_pre_apply]" in s.label for s in snaps)

                # 3) Optimistic lock conflict check (simulate human edit bumping workspace_revision)
                ep_after.workspace_revision = int(ep_after.workspace_revision) + 1
                session.add(ep_after)
                await session.commit()

                res_conflict = await apply_workspace_to_studio(
                    session,
                    app.state,
                    user=None,
                    episode_id=ep_id,
                    workspace_ep_dir=ep_dir,
                    summary="旧版本并发提交",
                )
                assert not res_conflict["ok"]
                assert res_conflict["status_code"] == 409
                assert len(res_conflict["conflicts"]) == 1


@pytest.mark.skipif(
    shutil.which("docker") is None
    or subprocess.run(
        ["docker", "image", "inspect", "voxstudio/audio-sandbox:v5"],
        capture_output=True,
    ).returncode
    != 0,
    reason="voxstudio/audio-sandbox:v5 image not yet built",
)
def test_real_docker_sandbox_network_none_and_readonly(tmp_path: Path) -> None:
    ws = tmp_path / "ws"
    sd = tmp_path / "run"
    ws.mkdir()
    sd.mkdir()
    ws.chmod(0o777)
    sd.chmod(0o777)
    cname = "voxsbx-ci-isolation-check"
    subprocess.run(["docker", "rm", "-f", cname], capture_output=True)
    cmd = build_docker_run_args(
        container_name=cname,
        image="voxstudio/audio-sandbox:v5",
        workspace_dir=ws,
        sock_dir=sd,
        cpu_limit=1.0,
        memory_limit="512m",
    )
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, check=True)
        assert r.returncode == 0
        # 1) External network MUST fail
        net = subprocess.run(
            ["docker", "exec", cname, "curl", "-fsS", "--max-time", "2", "http://1.1.1.1"],
            capture_output=True,
            text=True,
        )
        assert net.returncode != 0
        # 2) Root filesystem write MUST fail
        ro = subprocess.run(
            ["docker", "exec", cname, "bash", "-c", "touch /etc/should_fail"],
            capture_output=True,
            text=True,
        )
        assert ro.returncode != 0
        # 3) Running as non-root UID 10001
        uid = subprocess.run(["docker", "exec", cname, "id", "-u"], capture_output=True, text=True, check=True)
        assert uid.stdout.strip() == "10001"
        # 4) /workspace write MUST succeed
        rw = subprocess.run(
            ["docker", "exec", cname, "bash", "-c", "echo ok > /workspace/ok.txt && cat /workspace/ok.txt"],
            capture_output=True,
            text=True,
            check=True,
        )
        assert rw.stdout.strip() == "ok"
    finally:
        subprocess.run(["docker", "rm", "-f", cname], capture_output=True)
