from __future__ import annotations

from pathlib import Path

import httpx
import numpy as np

from vox_media_worker.dsp import apply_zero_crossing_fades


def test_strip_and_split_prompt_directive() -> None:
    from app.services.canvas_compiler import split_prompt_and_dialogue, strip_prompt_directive

    legacy = (
        "【场景：雨夜凶案｜暴雨深夜，老钟表匠反锁的工作坊内。】\n"
        "不要生成背景配乐（BGM 由独立音乐轨铺设），仅演绎自然对白、情绪呼吸与环境/动作音效。\n"
        "【角色声线锁定】报幕音色参考{{char:报幕}}。\n"
        "（音效：暴雨倾盆、瓷杯摔碎）\n"
        "报幕{{char:报幕}}（沉稳）：欢迎收听悬疑探案广播剧——《听不见的十点钟》。\n"
        "【情绪基调参考：悬疑（纯对白与拟音，无配乐）】"
    )
    directive, clean = split_prompt_and_dialogue(legacy)
    assert "不要生成背景配乐" in directive
    assert clean == "报幕：欢迎收听悬疑探案广播剧——《听不见的十点钟》。"
    assert strip_prompt_directive("纯对白没有指令") == "纯对白没有指令"


def test_fade_curve_shapes_differ_monotonically() -> None:
    sr = 48000
    tone = np.ones((sr // 2, 2), dtype=np.float32) * 0.8
    lin = apply_zero_crossing_fades(tone, sr, fade_in_ms=100, fade_out_ms=100, enforce_min=False, fade_in_curve="linear", fade_out_curve="linear")
    scu = apply_zero_crossing_fades(tone, sr, fade_in_ms=100, fade_out_ms=100, enforce_min=False, fade_in_curve="s_curve", fade_out_curve="s_curve")
    exp = apply_zero_crossing_fades(tone, sr, fade_in_ms=100, fade_out_ms=100, enforce_min=False, fade_in_curve="exponential", fade_out_curve="exponential")

    mid_in = int(sr * 0.025)  # t = 0.25 into 100ms fade-in
    # Exponential stays lower early in fade-in than S-curve and linear
    assert exp[mid_in, 0] < scu[mid_in, 0] < lin[mid_in, 0]
    assert lin[0, 0] == 0.0 and scu[0, 0] == 0.0 and exp[0, 0] == 0.0


async def test_patch_clip_and_omni_prompt_separation(tmp_path: Path) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'patch_test.db'}",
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
            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "精修测试", "mode": "radio_drama", "initial_episode_title": "EP1"},
                )
            ).json()
            ep_id = proj["episodes"][0]["episode_id"]

            seg = await client.post(
                f"/api/v1/episodes/{ep_id}/script/segment",
                json={
                    "raw_text": "林夏：茶水凉透了。\n陈默：九点半就死了。",
                    "production_mode": "seed_audio_omni",
                },
            )
            assert seg.status_code == 200, seg.text
            assert seg.json()["script_ir"]["scenes"][0]["production_mode"] == "seed_audio_omni"

            gen = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/ai-generate",
                json={"generation_mode": "seed_audio_omni", "auto_bind_assets": False},
            )
            assert gen.status_code == 200, gen.text
            omni_node = next(
                n for n in gen.json()["canvas"]["nodes"] if n["type"] == "take_compare_node"
            )
            assert "不要生成背景配乐" not in omni_node["data"]["text"]
            assert "不要生成背景配乐" in omni_node["data"]["prompt_directive"]
            assert len(omni_node["data"]["dialogue_lines"]) >= 1

            # Test AI local patch endpoint (uses built-in MockTTS -> 0 credits)
            patch_res = await client.post(
                f"/api/v1/episodes/{ep_id}/timeline/patch-clip",
                json={"text": "茶水已经凉透了", "tts_plugin_id": "mock-tts", "target_duration_ms": 1200},
            )
            assert patch_res.status_code == 200, patch_res.text
            body = patch_res.json()
            assert body["plugin_id"] == "mock-tts"
            assert body["media_asset"]["media_asset_id"].startswith("asset-")
