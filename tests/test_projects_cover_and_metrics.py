from __future__ import annotations

import base64
from pathlib import Path

import httpx


# Minimal valid 1x1 PNG
_TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


async def test_project_cover_upload_cache_and_aggregated_metrics(tmp_path: Path) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'proj_cover.db'}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=True,
    )
    app = create_app(
        settings=settings,
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )

    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # 1) Create project with cover preset
            cr = await client.post(
                "/api/v1/projects",
                json={
                    "title": "封面测试作品",
                    "mode": "radio_drama",
                    "description": "悬疑测试",
                    "cover_preset": "crimson_noir",
                    "initial_episode_title": "EP1 · 雨夜",
                },
            )
            assert cr.status_code == 201, cr.text
            proj = cr.json()
            pid = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]
            assert proj["cover_preset"] == "crimson_noir"
            assert proj["cover_url"] is None
            assert proj["episode_count"] == 1
            assert proj["latest_stage"] == "draft"

            # 2) Add a character & segment script to verify aggregated metrics
            await client.post(f"/api/v1/projects/{pid}/characters", json={"name": "林夏"})
            await client.post(
                f"/api/v1/episodes/{ep_id}/script/segment",
                json={"raw_text": "林夏：有人敲门。", "production_mode": "per_line"},
            )
            await client.patch(
                f"/api/v1/projects/{pid}/episodes/{ep_id}",
                json={"review_stage": "review_2"},
            )

            # 3) Upload > 5MB rejected with 413
            too_big = b"\x89PNG\r\n\x1a\n" + (b"\x00" * (5 * 1024 * 1024 + 16))
            r_big = await client.post(
                f"/api/v1/projects/{pid}/cover",
                files={"file": ("big.png", too_big, "image/png")},
            )
            assert r_big.status_code == 413

            # 4) Upload valid PNG cover
            r_up = await client.post(
                f"/api/v1/projects/{pid}/cover",
                files={"file": ("cover.png", _TINY_PNG, "image/png")},
            )
            assert r_up.status_code == 200, r_up.text
            updated = r_up.json()
            assert updated["cover_s3_key"] is not None
            assert updated["cover_url"].startswith(f"/api/v1/projects/{pid}/cover")

            # 5) Fetch cover image with long-lived Cache-Control
            r_img = await client.get(f"/api/v1/projects/{pid}/cover")
            assert r_img.status_code == 200
            assert "max-age=86400" in r_img.headers.get("cache-control", "")
            assert r_img.headers["content-type"].startswith("image/")

            # 6) Verify GET /api/v1/projects aggregated metrics
            listed = await client.get("/api/v1/projects")
            assert listed.status_code == 200
            item = next(p for p in listed.json() if p["project_id"] == pid)
            assert item["episode_count"] == 1
            assert item["character_count"] >= 1
            assert item["latest_stage"] == "review_2"
            assert item["episodes"][0]["has_script"] is True
            assert item["cover_url"] is not None
