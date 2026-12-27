from __future__ import annotations

import base64
import io
import json
import math
import shutil
import struct
import subprocess
import struct
import tempfile
import wave
import zipfile
from pathlib import Path

import httpx


def _sine_wav_b64(duration_s: float = 2.0, freq: float = 440.0, sr: int = 48000) -> str:
    n = int(duration_s * sr)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(n):
            sample = int(12000 * math.sin(2.0 * math.pi * freq * (i / sr)))
            frames.extend(struct.pack("<h", sample))
        wf.writeframes(bytes(frames))
    return base64.b64encode(buf.getvalue()).decode("ascii")


async def test_v2_templates_slots_clone_clockfit_and_delivery(tmp_path: Path) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.services.storage import InMemoryStorageService

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'v2_suite.db'}",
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
            # 1) Layer-3 Quick Template DB CRUD + Reset
            r_ls = await client.get("/api/v1/prompts/quick-templates")
            assert r_ls.status_code == 200
            assert len(r_ls.json()) >= 4
            assert (await client.delete("/api/v1/prompts/quick-templates/tpl-drama-omni")).status_code == 400

            r_ct = await client.post(
                "/api/v1/prompts/quick-templates",
                json={
                    "name": "自定义新闻模板",
                    "category": "radio_program",
                    "description": "测试模板",
                    "template_text": "【新闻：{{scene}}】{{voice_lock}}\n{{lines}}\n{{custom_note}}",
                },
            )
            assert r_ct.status_code == 201, r_ct.text
            tpl = r_ct.json()
            assert "custom_note" in tpl["variables"]
            tpl_id = tpl["template_id"]

            r_pt = await client.patch(
                f"/api/v1/prompts/quick-templates/{tpl_id}",
                json={"name": "已改名新闻模板"},
            )
            assert r_pt.status_code == 200 and r_pt.json()["name"] == "已改名新闻模板"
            assert (await client.delete(f"/api/v1/prompts/quick-templates/{tpl_id}")).status_code == 204

            r_rst = await client.post("/api/v1/prompts/quick-templates/tpl-radio-studio/reset")
            assert r_rst.status_code == 200 and r_rst.json()["is_builtin"] is True

            # 2) Project + Media Assets + Segment with explicit skill_ids
            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={
                        "title": "海鲜麻辣烫电台",
                        "mode": "radio_program",
                        "program_format": "dj",
                        "target_duration_s": 120,
                        "initial_hosts": ["DJ小北"],
                    },
                )
            ).json()
            pid = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]

            wav_b64 = _sine_wav_b64(2.0, 440.0)
            song_a = (await client.post("/api/v1/media/ingest", json={"name": "夜航主题曲", "kind": "bgm", "audio_b64": wav_b64})).json()
            field_a = (await client.post("/api/v1/media/ingest", json={"name": "记者连线", "kind": "dialogue_take", "audio_b64": wav_b64})).json()
            bed_a = (await client.post("/api/v1/media/ingest", json={"name": "电台垫乐", "kind": "bgm", "audio_b64": wav_b64})).json()
            jingle_a = (await client.post("/api/v1/media/ingest", json={"name": "片头Jingle", "kind": "sfx", "audio_b64": wav_b64})).json()

            await client.patch(
                f"/api/v1/projects/{pid}",
                json={
                    "broadcast_packaging": {
                        "intro_jingle_asset_id": jingle_a["media_asset_id"],
                        "bed_music_asset_id": bed_a["media_asset_id"],
                        "bed_music_auto_ducking": True,
                        "bed_music_gain_db": -8.0,
                    }
                },
            )

            r_seg = await client.post(
                f"/api/v1/episodes/{ep_id}/script/segment",
                json={
                    "raw_text": "DJ小北：欢迎来到深夜音乐台。",
                    "production_mode": "per_line",
                    "skill_ids": ["skill-radio-dj"],
                },
            )
            assert r_seg.status_code == 200, r_seg.text

            # 3) Save mixed rundown: dialogue + song audio_slot + field_recording audio_slot
            chars = (await client.get(f"/api/v1/projects/{pid}/characters")).json()
            ir = {
                "episode_id": ep_id,
                "version": 1,
                "characters": chars,
                "scenes": [
                    {
                        "scene_id": "scene-open",
                        "title": "开场口播",
                        "scene_kind": "dialogue",
                        "production_mode": "per_line",
                        "attached_skill_ids": ["skill-radio-dj"],
                        "lines": [
                            {
                                "line_id": "l-open-1",
                                "character_id": chars[0]["character_id"],
                                "text": "晚上好，这里是深夜城市之声。",
                                "emotion_tag": "calm",
                                "active_take_id": "tk1",
                                "takes": [
                                    {
                                        "take_id": "tk1",
                                        "plugin_id": "human-mic",
                                        "media_asset_id": field_a["media_asset_id"],
                                        "duration_ms": 2000,
                                    }
                                ],
                            },
                            {
                                "line_id": "l-open-2",
                                "character_id": chars[0]["character_id"],
                                "text": "先送上一首夜航主题曲。",
                                "emotion_tag": "calm",
                                "active_take_id": "tk2",
                                "takes": [
                                    {
                                        "take_id": "tk2",
                                        "plugin_id": "human-mic",
                                        "media_asset_id": field_a["media_asset_id"],
                                        "duration_ms": 2000,
                                    }
                                ],
                            },
                        ],
                    },
                    {
                        "scene_id": "slot-song-1",
                        "title": "夜航主题曲",
                        "scene_kind": "audio_slot",
                        "slot_role": "song",
                        "slot_media_asset_id": song_a["media_asset_id"],
                        "slot_media_name": "夜航主题曲",
                        "slot_duration_ms": 2000,
                        "slot_track_type": "bgm",
                        "slot_gain_db": -2.0,
                        "lines": [],
                    },
                    {
                        "scene_id": "slot-field-1",
                        "title": "现场采访实录",
                        "scene_kind": "audio_slot",
                        "slot_role": "field_recording",
                        "slot_media_asset_id": field_a["media_asset_id"],
                        "slot_media_name": "记者连线",
                        "slot_duration_ms": 2000,
                        "slot_track_type": "dialogue_main",
                        "lines": [],
                    },
                ],
            }
            assert (await client.put(f"/api/v1/episodes/{ep_id}/script", json=ir)).status_code == 200

            # AI Director creates sequential is_rundown_slot nodes
            r_ai = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/ai-generate",
                json={"generation_mode": "hybrid", "preserve_locked": False, "auto_bind_assets": False},
            )
            assert r_ai.status_code == 200, r_ai.text
            slot_nodes = [
                n for n in r_ai.json()["canvas"]["nodes"]
                if n["data"].get("is_rundown_slot") is True
            ]
            assert len(slot_nodes) == 2

            # Compile puts audio_slot clips sequentially on target tracks + intro jingle
            r_cmp = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/compile",
                json={"auto_synthesize_missing": False, "apply_broadcast_packaging": True},
            )
            assert r_cmp.status_code == 200, r_cmp.text
            tl = r_cmp.json()
            bgm_clips = next(t["clips"] for t in tl["tracks"] if t["track_type"] == "bgm")
            dlg_clips = next(t["clips"] for t in tl["tracks"] if t["track_type"] == "dialogue_main")
            assert any(c.get("source_node_id") == "node-slot-slot-song-1" for c in bgm_clips)
            assert any(c.get("source_node_id") == "node-slot-slot-field-1" for c in dlg_clips)

            # 4) Set Template Episode & Clone Episode 2
            r_st = await client.post(f"/api/v1/projects/{pid}/episodes/{ep_id}/set-template")
            assert r_st.status_code == 200 and r_st.json()["template_episode_id"] == ep_id

            r_cl = await client.post(
                f"/api/v1/projects/{pid}/episodes/clone",
                json={"title": "第 2 期"},
            )
            assert r_cl.status_code == 201, r_cl.text
            cl_ep = r_cl.json()["episode"]
            assert cl_ep["episode_number"] == 2
            assert cl_ep["cloned_from_episode_id"] if "cloned_from_episode_id" in cl_ep else r_cl.json()["cloned_from_episode_id"] == ep_id
            cl_scenes = cl_ep["script_ir"]["scenes"]
            assert len(cl_scenes) == 3
            # Dialogue takes cleared, audio slots preserved!
            assert cl_scenes[0]["lines"][0]["takes"] == []
            assert cl_scenes[1]["slot_media_asset_id"] == song_a["media_asset_id"]
            assert cl_ep["timeline_json"] is not None

            # 5) Smart Clock-Fit Preview & Apply
            r_cf_prev = await client.post(
                f"/api/v1/render/episodes/{ep_id}/clock-fit",
                json={"target_duration_s": 8.0, "apply": False},
            )
            assert r_cf_prev.status_code == 200, r_cf_prev.text
            assert len(r_cf_prev.json()["plan"]["strategies"]) == 4

            r_cf_app = await client.post(
                f"/api/v1/render/episodes/{ep_id}/clock-fit",
                json={"target_duration_s": 8.0, "apply": True, "strategy": "auto"},
            )
            assert r_cf_app.status_code == 200, r_cf_app.text
            assert r_cf_app.json()["applied"] is True
            assert abs(r_cf_app.json()["new_duration_s"] - 8.0) < 2.5

            # 6) One-Click Delivery Package ZIP (WAV + -16 LUFS M4A + SRT + LRC + PDF + HTML + manifest)
            r_dlv = await client.post(f"/api/v1/render/episodes/{ep_id}/delivery-package")
            assert r_dlv.status_code == 200, r_dlv.text
            dlv = r_dlv.json()
            assert dlv["size_bytes"] > 1000
            r_zip = await client.get(dlv["download_path"])
            assert r_zip.status_code == 200

            with zipfile.ZipFile(io.BytesIO(r_zip.content), "r") as zf:
                names = set(zf.namelist())
                assert {
                    "01_broadcast_master_48k24b_23lufs.wav",
                    "02_podcast_distribution_16lufs.m4a",
                    "03_subtitles.srt",
                    "04_lyrics.lrc",
                    "05_qa_signoff_report.pdf",
                    "06_qa_signoff_report.html",
                    "manifest.json",
                } <= names
                pdf_b = zf.read("05_qa_signoff_report.pdf")
                assert pdf_b.startswith(b"%PDF-1.4") and b"%%EOF" in pdf_b
                srt_s = zf.read("03_subtitles.srt").decode("utf-8")
                assert "-->" in srt_s
                m4a_b = zf.read("02_podcast_distribution_16lufs.m4a")
                manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
                assert manifest["podcast_distribution"]["chapters_count"] >= 1

                if shutil.which("ffprobe"):
                    with tempfile.NamedTemporaryFile(suffix=".m4a", delete=True) as tf:
                        tf.write(m4a_b)
                        tf.flush()
                        out = subprocess.check_output(
                            ["ffprobe", "-v", "error", "-show_chapters", "-show_streams", "-of", "json", tf.name],
                            text=True,
                        )
                        probe = json.loads(out)
                        assert any(s["codec_type"] == "audio" for s in probe["streams"])
                        assert len(probe.get("chapters") or []) >= 1
