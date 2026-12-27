from __future__ import annotations

from pathlib import Path

import httpx


async def test_quick_produce_and_push_to_timeline(tmp_path: Path) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'fast_lane_v21.db'}",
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
            # 1) One-click quick-produce on a blank episode
            proj = await client.post(
                "/api/v1/projects",
                json={"title": "一键出初版测试剧", "mode": "radio_drama"},
            )
            assert proj.status_code in (200, 201), proj.text
            proj_data = proj.json()
            project_id = proj_data["project_id"]
            episode_id = proj_data["episodes"][0]["episode_id"]

            resp = await client.post(
                f"/api/v1/episodes/{episode_id}/quick-produce",
                json={
                    "raw_text": (
                        "【雨夜钟表铺】\n"
                        "林夏：陈队，茶水彻底凉透了，死亡时间绝不会晚于九点四十五分。\n"
                        "陈默：有意思，可九点五十九分死者居然发了条语音。\n"
                        "顾怀安：阿清，别来找我了，铺子我不会卖的。"
                    ),
                    "style_preset": "radio_drama",
                    "production_mode": "auto",
                    "async_mode": False,
                },
            )
            assert resp.status_code == 200, resp.text
            job = resp.json()
            assert job["status"] == "succeeded", job
            assert job["progress_pct"] == 100
            assert job["result"]["stage"] == "done"
            assert job["result"]["scene_count"] >= 1
            assert job["result"]["line_count"] >= 2
            assert job["result"]["ready_audio_count"] >= 2
            assert job["result"]["clip_count"] >= 2

            chars = (await client.get(f"/api/v1/projects/{project_id}/characters")).json()
            assert len(chars) >= 2
            for ch in chars:
                has_voice = bool(ch.get("voice_asset_id")) or bool(
                    (ch.get("default_params") or {}).get("voice_id")
                )
                assert has_voice, f"Character {ch['name']} missing auto-assigned voice card"

            tl = (await client.get(f"/api/v1/episodes/{episode_id}/timeline")).json()
            assert sum(len(t["clips"]) for t in tl["tracks"]) >= 2

            # 2) Direct ① -> ③ push-to-timeline preserves manual clips
            proj2 = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "直推剪辑台测试", "mode": "radio_program"},
                )
            ).json()
            ep2_id = proj2["episodes"][0]["episode_id"]

            seg = await client.post(
                f"/api/v1/episodes/{ep2_id}/script/segment",
                json={
                    "raw_text": "主理人：欢迎收听晚间电台。\n搭档：今晚聊聊最离谱的闲置好物。",
                    "production_mode": "per_line",
                },
            )
            assert seg.status_code == 200, seg.text

            tl2 = (await client.get(f"/api/v1/episodes/{ep2_id}/timeline")).json()
            manual_clip = {
                "clip_id": "clip-manual-keep",
                "media_asset_id": "asset-manual-placeholder",
                "display_label": "手动贴片",
                "start_ms": 5000,
                "duration_ms": 1200,
                "source_offset_ms": 0,
                "gain_db": 0.0,
                "pan": 0.0,
                "playback_rate": 1.0,
                "fade_in_ms": 10,
                "fade_out_ms": 10,
                "volume_envelope": [],
                "pan_envelope": [],
                "effect_chain": [],
            }
            tl2["tracks"][0]["clips"].append(manual_clip)
            assert (
                await client.put(f"/api/v1/episodes/{ep2_id}/timeline", json=tl2)
            ).status_code == 200

            push = await client.post(
                f"/api/v1/episodes/{ep2_id}/script/push-to-timeline",
                json={"apply_broadcast_packaging": True, "auto_synthesize_missing": False},
            )
            assert push.status_code == 200, push.text
            out_tl = push.json()["timeline"]
            all_clip_ids = [c["clip_id"] for t in out_tl["tracks"] for c in t["clips"]]
            assert "clip-manual-keep" in all_clip_ids
