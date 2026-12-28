from __future__ import annotations

import io
import os
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
import yaml
from botocore.response import StreamingBody
from botocore.stub import Stubber
from sqlalchemy import func, select

from app.core.config import Settings
from app.main import create_app
from app.models.tables import PluginUsageLogRow
from app.services.storage import RustFSStorageService
from vox_contracts import CONTRACT_VERSION, PluginCapability

ROOT = Path(__file__).resolve().parent.parent
API_DIR = ROOT / "apps" / "api"

FORBIDDEN_GPU_PACKAGES = (
    "torch",
    "pytorch",
    "vllm",
    "transformers",
    "diffusers",
    "accelerate",
    "tensorflow",
    "onnxruntime-gpu",
    "cuda",
    "triton",
)


def _make_test_app(tmp_path: Path):
    db_file = tmp_path / "test_api.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_file}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=True,
    )
    return create_app(settings=settings)


async def test_health_and_plugin_registry_crud_and_secret_redaction(tmp_path: Path) -> None:
    app = _make_test_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            health = await client.get("/health")
            assert health.status_code == 200
            hdata = health.json()
            assert hdata["status"] == "ok"
            assert hdata["contract_version"] == CONTRACT_VERSION
            assert hdata["components"]["database"]["status"] == "ok"
            assert hdata["components"]["valkey"]["status"] == "ok"
            assert hdata["components"]["rustfs"]["status"] == "ok"

            listing = await client.get("/api/v1/plugins")
            assert listing.status_code == 200
            plugins = listing.json()
            mocks = [p for p in plugins if p["provider_type"] == "mock"]
            presets = [p for p in plugins if p["extra_config"].get("builtin_preset")]
            assert len(mocks) == 6
            assert {p["capability"] for p in mocks} == {c.value for c in PluginCapability}
            assert {"minimax-llm", "minimax-tts", "jimeng-seed-audio", "jimeng-seed-music"} <= {
                p["plugin_id"] for p in presets
            }
            assert all(p["enabled"] is False and p["has_api_key"] is False for p in presets)

            created = await client.post(
                "/api/v1/plugins",
                json={
                    "plugin_id": "ext-tts-seed",
                    "name": "Seed Audio External",
                    "capability": "tts",
                    "provider_type": "http",
                    "endpoint_url": "https://example.invalid/tts",
                    "api_key": "super-secret-token",
                    "max_concurrency": 2,
                    "routing_weight": 50,
                },
            )
            assert created.status_code == 201
            cdata = created.json()
            assert cdata["has_api_key"] is True
            assert "api_key" not in cdata
            assert "super-secret-token" not in created.text

            dup = await client.post(
                "/api/v1/plugins",
                json={
                    "plugin_id": "ext-tts-seed",
                    "name": "Duplicate",
                    "capability": "tts",
                    "provider_type": "http",
                    "endpoint_url": "https://example.invalid/tts",
                },
            )
            assert dup.status_code == 409

            patched = await client.patch(
                "/api/v1/plugins/ext-tts-seed",
                json={"max_concurrency": 5, "enabled": False},
            )
            assert patched.status_code == 200
            assert patched.json()["max_concurrency"] == 5
            assert patched.json()["enabled"] is False

            deleted = await client.delete("/api/v1/plugins/ext-tts-seed")
            assert deleted.status_code == 204

            missing = await client.get("/api/v1/plugins/ext-tts-seed")
            assert missing.status_code == 404


async def test_invoke_all_six_capabilities_and_usage_logs(tmp_path: Path) -> None:
    app = _make_test_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            calls = [
                ("tts", {"text": "你好", "target_duration_ms": 500}),
                ("audio_process", {"operation": "super_resolution"}),
                ("asr_qa", {"expected_text": "正常文本"}),
                ("llm", {"messages": [{"role": "user", "content": "旁白：开场。"}]}),
                ("media_search", {"query": "雨声", "limit": 3}),
                ("audio_fx", {"action": "describe"}),
                ("audio_fx", {"effect_name": "phone", "audition_duration_ms": 500}),
            ]
            for cap, body in calls:
                resp = await client.post(f"/api/v1/plugins/invoke/{cap}", json=body)
                assert resp.status_code == 200, f"{cap} failed: {resp.text}"
                data = resp.json()
                assert data["capability"] == cap
                assert data["plugin_id"].startswith("mock-")

            health_check = await client.post("/api/v1/plugins/mock-tts/health")
            assert health_check.status_code == 200
            assert health_check.json()["status"] == "ok"

        async with app.state.session_factory() as session:
            count = (await session.execute(select(func.count()).select_from(PluginUsageLogRow))).scalar_one()
            assert count == 7


async def test_concurrency_limiter_returns_429_when_saturated(tmp_path: Path) -> None:
    app = _make_test_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            await client.patch("/api/v1/plugins/mock-tts", json={"max_concurrency": 1})

            async with app.state.limiter.slot("mock-tts", max_concurrency=1):
                blocked = await client.post(
                    "/api/v1/plugins/invoke/tts?plugin_id=mock-tts",
                    json={"text": "限流测试", "target_duration_ms": 200},
                )
                assert blocked.status_code == 429

            allowed = await client.post(
                "/api/v1/plugins/invoke/tts?plugin_id=mock-tts",
                json={"text": "释放后重试", "target_duration_ms": 200},
            )
            assert allowed.status_code == 200


async def test_rustfs_storage_client_path_style_and_stubbed_io() -> None:
    svc = RustFSStorageService(
        endpoint_url="http://rustfs.local:9000",
        access_key="ak",
        secret_key="sk",
        bucket="voxstudio-media",
        region="us-east-1",
    )
    assert svc.client_config.signature_version == "s3v4"
    assert svc.client_config.s3["addressing_style"] == "path"

    payload = b"hello-rustfs"
    with Stubber(svc.s3) as stubber:
        stubber.add_response(
            "put_object",
            {"ETag": '"abc"'},
            {
                "Bucket": "voxstudio-media",
                "Key": "test/clip.wav",
                "Body": payload,
                "ContentType": "audio/wav",
            },
        )
        stubber.add_response(
            "get_object",
            {"Body": StreamingBody(io.BytesIO(payload), len(payload))},
            {"Bucket": "voxstudio-media", "Key": "test/clip.wav"},
        )
        key = await svc.upload_bytes("test/clip.wav", payload, "audio/wav")
        assert key == "test/clip.wav"
        data = await svc.download_bytes("test/clip.wav")
        assert data == payload

    url = await svc.generate_presigned_url("test/clip.wav", expires_in_s=60)
    assert "http://rustfs.local:9000/voxstudio-media/test/clip.wav" in url


def test_alembic_upgrade_and_downgrade_cycle(tmp_path: Path) -> None:
    db_file = tmp_path / "alembic_cycle.db"
    env = os.environ.copy()
    env["DATABASE_URL"] = f"sqlite+aiosqlite:///{db_file}"
    alembic_bin = Path(sys.executable).parent / "alembic"

    up = subprocess.run(
        [str(alembic_bin), "upgrade", "head"],
        cwd=API_DIR,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert up.returncode == 0, up.stderr

    down = subprocess.run(
        [str(alembic_bin), "downgrade", "base"],
        cwd=API_DIR,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert down.returncode == 0, down.stderr

    up2 = subprocess.run(
        [str(alembic_bin), "upgrade", "head"],
        cwd=API_DIR,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert up2.returncode == 0, up2.stderr


def test_docker_compose_and_zero_gpu_iron_law() -> None:
    compose = yaml.safe_load((ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
    services = compose["services"]
    assert {"postgres", "rustfs", "valkey", "api", "media-worker"} <= set(services.keys())
    assert services["postgres"]["image"] == "pgvector/pgvector:pg16"
    assert services["rustfs"]["image"] == "rustfs/rustfs:latest"
    assert services["valkey"]["image"] == "valkey/valkey:9-alpine"
    assert set(compose["volumes"].keys()) >= {"pg_data", "rustfs_data", "valkey_data"}

    for pyproject in ROOT.rglob("pyproject.toml"):
        content = pyproject.read_text(encoding="utf-8").lower()
        for pkg in FORBIDDEN_GPU_PACKAGES:
            assert f'"{pkg}' not in content and f"'{pkg}" not in content, (
                f"Forbidden GPU/DL package '{pkg}' found in {pyproject}"
            )
