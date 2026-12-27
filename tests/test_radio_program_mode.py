from __future__ import annotations

from pathlib import Path

import httpx


async def test_radio_program_hosts_and_ai_director(tmp_path: Path) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'radio_prog.db'}",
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
            # 1) Reject more than 6 initial_hosts
            r_too_many = await client.post(
                "/api/v1/projects",
                json={
                    "title": "超员电台",
                    "mode": "radio_program",
                    "initial_hosts": ["A", "B", "C", "D", "E", "F", "G"],
                },
            )
            assert r_too_many.status_code == 422

            # 2) Create a 6-host radio program
            cr = await client.post(
                "/api/v1/projects",
                json={
                    "title": "声音圆桌 FM98.6",
                    "mode": "radio_program",
                    "description": "六主播访谈与 DJ 音乐节目",
                    "cover_preset": "violet_pulse",
                    "initial_episode_title": "第 1 期",
                    "initial_hosts": ["主持人", "男主播", "女主播", "嘉宾A", "嘉宾B", "评论员"],
                },
            )
            assert cr.status_code == 201, cr.text
            proj = cr.json()
            assert proj["mode"] == "radio_program"
            assert proj["character_count"] == 6
            assert proj["episodes"][0]["title"] == "第 1 期"
            pid = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]

            chars_r = await client.get(f"/api/v1/projects/{pid}/characters")
            assert chars_r.status_code == 200
            chars = chars_r.json()
            assert len(chars) == 6
            assert [c["name"] for c in chars] == [
                "主持人",
                "男主播",
                "女主播",
                "嘉宾A",
                "嘉宾B",
                "评论员",
            ]
            assert all(c["default_params"].get("role") == "host" for c in chars)

            # 3) Save two explicit scenes: dry studio (mentions 大厅/走廊) vs caller hotline (听众热线)
            ir_payload = {
                "episode_id": ep_id,
                "version": 1,
                "characters": chars,
                "scenes": [
                    {
                        "scene_id": "scene-1",
                        "title": "新闻快讯与播报",
                        "description": "早间演播室，提到市政大厅和走廊新闻",
                        "production_mode": "per_line",
                        "lines": [
                            {
                                "line_id": "s1-line-1",
                                "character_id": chars[0]["character_id"],
                                "text": "早上好，今天市政大厅走廊举办声音艺术展。",
                                "emotion_tag": "calm",
                                "sfx_hints": ["新闻片头音"],
                                "bgm_mood": "新闻垫乐",
                            }
                        ],
                    },
                    {
                        "scene_id": "scene-2",
                        "title": "听众热线互动",
                        "description": "晚间脱口秀连线环节",
                        "production_mode": "per_line",
                        "lines": [
                            {
                                "line_id": "s2-line-1",
                                "character_id": chars[1]["character_id"],
                                "text": "下面接通第一位听众热线，你好！",
                                "emotion_tag": "happy",
                                "sfx_hints": ["听众热线"],
                                "bgm_mood": "轻快律动",
                            }
                        ],
                    },
                ],
            }
            save_r = await client.put(f"/api/v1/episodes/{ep_id}/script", json=ir_payload)
            assert save_r.status_code == 200, save_r.text

            # 4) Segment endpoint works cleanly for radio_program
            seg_r = await client.post(
                f"/api/v1/episodes/{ep_id}/script/segment",
                json={
                    "raw_text": "主持人：欢迎收听早间新闻。\n男主播：现在播报天气。",
                    "production_mode": "per_line",
                },
            )
            assert seg_r.status_code == 200, seg_r.text

            # Restore two-scene script before testing AI Director
            await client.put(f"/api/v1/episodes/{ep_id}/script", json=ir_payload)

            # 5) AI Director in per_line mode: dry booth (no hall reverb) + explicit hotline phone FX + auto_ducking BGM
            ai_per_line = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/ai-generate",
                json={
                    "generation_mode": "per_line",
                    "preserve_locked": False,
                    "auto_bind_assets": False,
                },
            )
            assert ai_per_line.status_code == 200, ai_per_line.text
            pl_nodes = ai_per_line.json()["canvas"]["nodes"]
            pl_fx = [n for n in pl_nodes if n["type"] == "audio_fx_node"]
            # Scene 1 must stay dry (no hall reverb despite mentioning 大厅/走廊)
            assert all(n["parent_id"] != "group-scene-1" for n in pl_fx)
            # Scene 2 must mount phone FX for 听众热线
            s2_fx = [n for n in pl_fx if n["parent_id"] == "group-scene-2"]
            assert len(s2_fx) == 1
            assert s2_fx[0]["data"]["preset"] == "phone"

            # 6) AI Director in seed_audio_omni mode: broadcast studio framing + auto_ducking BGM + no whole-block phone distortion
            ai_r = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/ai-generate",
                json={
                    "generation_mode": "seed_audio_omni",
                    "preserve_locked": False,
                    "auto_bind_assets": False,
                },
            )
            assert ai_r.status_code == 200, ai_r.text
            canvas = ai_r.json()["canvas"]
            nodes = canvas["nodes"]

            omni_nodes = [n for n in nodes if n["type"] == "take_compare_node"]
            assert len(omni_nodes) == 2
            prompt_s1 = omni_nodes[0]["data"]["prompt_directive"]
            assert "广播节目环节" in prompt_s1
            assert "直播间清晰干声直录" in prompt_s1
            assert "不要生成背景配乐与歌曲" in prompt_s1

            omni_fx = [n for n in nodes if n["type"] == "audio_fx_node"]
            assert all(n["parent_id"] != "group-scene-1" for n in omni_fx)
            assert all(n["parent_id"] != "group-scene-2" for n in omni_fx)

            bgm_nodes = [
                n for n in nodes if n["type"] == "music_sfx_node" and n["data"].get("track_type") == "bgm"
            ]
            assert len(bgm_nodes) == 2
            assert all(n["data"]["auto_ducking"] is True for n in bgm_nodes)
            assert all("广播节目" in n["data"]["music_prompt"] for n in bgm_nodes)
