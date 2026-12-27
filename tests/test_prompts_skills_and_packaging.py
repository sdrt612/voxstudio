from __future__ import annotations

import base64
import io
import math
import struct
import wave
from pathlib import Path

import httpx


def _make_sine_wav_b64(duration_s: float = 1.2, freq: float = 440.0, sr: int = 48000) -> str:
    n = int(duration_s * sr)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(n):
            sample = int(10000 * math.sin(2.0 * math.pi * freq * (i / sr)))
            frames.extend(struct.pack("<h", sample))
        wf.writeframes(bytes(frames))
    return base64.b64encode(buf.getvalue()).decode("ascii")


async def test_three_layer_prompts_skills_hybrid_and_packaging(tmp_path: Path) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'prompts_skills.db'}",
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
            # 1) Layer 1 system prompts seeded, editable, and resettable
            r_sys = await client.get("/api/v1/prompts/system")
            assert r_sys.status_code == 200, r_sys.text
            sys_prompts = r_sys.json()
            assert len(sys_prompts) >= 8
            keys = {p["prompt_key"] for p in sys_prompts}
            assert {"script_segment_radio_drama", "script_segment_radio_program", "seed_audio_director", "music_qa_rewrite"} <= keys

            r_upd = await client.put(
                "/api/v1/prompts/system/seed_audio_director",
                json={"content": "自定义导演提示词 {{scene_title}} {{skills_context}}"},
            )
            assert r_upd.status_code == 200
            assert r_upd.json()["is_customized"] is True

            r_rst = await client.post("/api/v1/prompts/system/seed_audio_director/reset")
            assert r_rst.status_code == 200
            assert r_rst.json()["is_customized"] is False

            # 2) Layer 2 creation Skills seeded, custom CRUD, builtin delete blocked
            r_skills = await client.get("/api/v1/prompts/skills")
            assert r_skills.status_code == 200
            skills = r_skills.json()
            assert len(skills) >= 5
            assert any(s["skill_id"] == "skill-radio-talk" for s in skills)

            r_del_builtin = await client.delete("/api/v1/prompts/skills/skill-radio-talk")
            assert r_del_builtin.status_code == 400

            r_create_sk = await client.post(
                "/api/v1/prompts/skills",
                json={
                    "name": "早高峰快节奏规范",
                    "category": "radio_program",
                    "program_formats": ["news"],
                    "description": "测试自定义规范",
                    "content_md": "# 早高峰快节奏规范\n\n- 缩短句间气口至 0.2s",
                    "tags": ["测试", "快节奏"],
                },
            )
            assert r_create_sk.status_code == 201
            custom_sk_id = r_create_sk.json()["skill_id"]

            r_patch_sk = await client.patch(
                f"/api/v1/prompts/skills/{custom_sk_id}",
                json={"description": "已更新描述"},
            )
            assert r_patch_sk.status_code == 200
            assert r_patch_sk.json()["description"] == "已更新描述"

            # 3) Compose director prompt with mounted Skill + reverse distill Skill
            r_comp = await client.post(
                "/api/v1/prompts/compose-director",
                json={
                    "scene_title": "开场脱口秀",
                    "program_type": "talk",
                    "characters": ["主理人", "搭档A"],
                    "lines": [
                        {"speaker": "主理人", "text": "欢迎来到晚间胡侃电台！", "emotion_tag": "happy"},
                        {"speaker": "搭档A", "text": "今天话题绝对够劲爆！", "emotion_tag": "happy"},
                    ],
                    "skill_ids": ["skill-radio-talk"],
                    "mode": "radio_rewrite",
                },
            )
            assert r_comp.status_code == 200, r_comp.text
            comp = r_comp.json()
            assert "不要生成背景配乐" in comp["prompt"]
            assert comp["used_skills"][0]["skill_id"] == "skill-radio-talk"

            r_dist = await client.post(
                "/api/v1/prompts/distill-skill",
                json={
                    "source_prompt": comp["prompt"],
                    "category": "radio_program",
                    "suggested_name": "测试沉淀规范",
                },
            )
            assert r_dist.status_code == 200, r_dist.text
            assert r_dist.json()["content_md"].startswith("# ")

            # Delete custom skill works
            assert (await client.delete(f"/api/v1/prompts/skills/{custom_sk_id}")).status_code == 204

            # 4) Layer 3 quick templates
            r_tpl = await client.get("/api/v1/prompts/quick-templates")
            assert r_tpl.status_code == 200
            assert len(r_tpl.json()) >= 4

            # 5) Create radio_program with program_format="talk" auto-links skill-radio-talk
            r_proj = await client.post(
                "/api/v1/projects",
                json={
                    "title": "晚高峰脱口秀",
                    "mode": "radio_program",
                    "program_format": "talk",
                    "target_duration_s": 1800,
                    "initial_hosts": ["主理人", "搭档A"],
                },
            )
            assert r_proj.status_code == 201, r_proj.text
            proj = r_proj.json()
            pid = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]
            assert proj["program_format"] == "talk"
            assert proj["default_skill_ids"] == ["skill-radio-talk"]
            assert proj["target_duration_s"] == 1800

            # Ingest mock media assets for broadcast packaging
            wav_b64 = _make_sine_wav_b64(1.5, 440.0)
            intro_a = (await client.post("/api/v1/media/ingest", json={"name": "片头Jingle", "kind": "sfx", "audio_b64": wav_b64})).json()
            stinger_a = (await client.post("/api/v1/media/ingest", json={"name": "转场片花", "kind": "sfx", "audio_b64": wav_b64})).json()
            bed_a = (await client.post("/api/v1/media/ingest", json={"name": "节目垫乐", "kind": "bgm", "audio_b64": wav_b64})).json()
            outro_a = (await client.post("/api/v1/media/ingest", json={"name": "片尾Jingle", "kind": "sfx", "audio_b64": wav_b64})).json()
            take_a = (await client.post("/api/v1/media/ingest", json={"name": "开场Take", "kind": "dialogue_take", "audio_b64": wav_b64})).json()

            r_pkg = await client.patch(
                f"/api/v1/projects/{pid}",
                json={
                    "broadcast_packaging": {
                        "intro_jingle_asset_id": intro_a["media_asset_id"],
                        "stinger_asset_id": stinger_a["media_asset_id"],
                        "bed_music_asset_id": bed_a["media_asset_id"],
                        "bed_music_gain_db": -9.5,
                        "bed_music_auto_ducking": True,
                        "outro_jingle_asset_id": outro_a["media_asset_id"],
                    }
                },
            )
            assert r_pkg.status_code == 200, r_pkg.text
            assert r_pkg.json()["broadcast_packaging"]["bed_music_gain_db"] == -9.5

            # 6) Hybrid script: Scene 1 = seed_audio_omni (with custom director_prompt), Scene 2 = per_line
            chars = (await client.get(f"/api/v1/projects/{pid}/characters")).json()
            custom_dir_prompt = "【自定义导演指令】开场轻松松弛，不要生成背景配乐。"
            ir = {
                "episode_id": ep_id,
                "version": 1,
                "characters": chars,
                "scenes": [
                    {
                        "scene_id": "scene-1",
                        "title": "开场脱口秀互动",
                        "description": "轻松开场",
                        "production_mode": "seed_audio_omni",
                        "director_prompt": custom_dir_prompt,
                        "attached_skill_ids": ["skill-radio-talk"],
                        "omni_params": {"pause_style": "tight", "speed_factor": 1.05},
                        "lines": [
                            {
                                "line_id": "s1-line-1",
                                "character_id": chars[0]["character_id"],
                                "text": "大家好，今晚聊聊通勤奇遇！",
                                "emotion_tag": "happy",
                                "active_take_id": "t1",
                                "takes": [
                                    {
                                        "take_id": "t1",
                                        "plugin_id": "mock-tts",
                                        "media_asset_id": take_a["media_asset_id"],
                                        "duration_ms": 1500,
                                    }
                                ],
                            }
                        ],
                    },
                    {
                        "scene_id": "scene-2",
                        "title": "硬新闻播报",
                        "description": "字正腔圆",
                        "production_mode": "per_line",
                        "lines": [
                            {
                                "line_id": "s2-line-1",
                                "character_id": chars[1]["character_id"],
                                "text": "本台刚刚收到最新路况播报。",
                                "emotion_tag": "calm",
                                "active_take_id": "t2",
                                "takes": [
                                    {
                                        "take_id": "t2",
                                        "plugin_id": "mock-tts",
                                        "media_asset_id": take_a["media_asset_id"],
                                        "duration_ms": 1500,
                                    }
                                ],
                            }
                        ],
                    },
                ],
            }
            assert (await client.put(f"/api/v1/episodes/{ep_id}/script", json=ir)).status_code == 200

            # AI Director hybrid mode preserves Scene 1 omni + custom prompt and Scene 2 per_line
            r_hyb = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/ai-generate",
                json={"generation_mode": "hybrid", "preserve_locked": False, "auto_bind_assets": False},
            )
            assert r_hyb.status_code == 200, r_hyb.text
            c_nodes = r_hyb.json()["canvas"]["nodes"]
            s1_nodes = [n for n in c_nodes if n["parent_id"] == "group-scene-1" and n["type"] == "take_compare_node"]
            s2_nodes = [n for n in c_nodes if n["parent_id"] == "group-scene-2" and n["type"] == "take_compare_node"]
            assert len(s1_nodes) == 1 and s1_nodes[0]["data"]["generation_mode"] == "omni_scene"
            assert s1_nodes[0]["data"]["prompt_directive"] == custom_dir_prompt
            assert s1_nodes[0]["data"]["attached_skill_ids"] == ["skill-radio-talk"]
            assert len(s2_nodes) == 1 and s2_nodes[0]["data"].get("generation_mode") != "omni_scene"

            # Compile with broadcast packaging -> places intro, stinger, bed music (auto_ducking=True), and outro
            r_cmp = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/compile",
                json={"auto_synthesize_missing": False, "apply_broadcast_packaging": True},
            )
            assert r_cmp.status_code == 200, r_cmp.text
            tl = r_cmp.json()
            all_clips = [cl for tr in tl["tracks"] for cl in tr["clips"]]
            source_ids = {cl.get("source_node_id") for cl in all_clips}
            assert "pkg-intro-jingle" in source_ids
            assert "pkg-stinger-1" in source_ids
            assert "pkg-bed-music" in source_ids
            assert "pkg-outro-jingle" in source_ids
            bgm_track = next(tr for tr in tl["tracks"] if tr["track_type"] == "bgm")
            assert bgm_track["auto_ducking"]["enabled"] is True
