from __future__ import annotations

import base64
from pathlib import Path

import httpx

from app.core.config import Settings
from app.main import create_app
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes


def _make_app(tmp_path: Path):
    return create_app(
        settings=Settings(
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'phase3.db'}",
            storage_backend="memory",
            limiter_backend="memory",
            enable_builtin_mocks=True,
        )
    )


async def test_canvas_seed_compile_and_timeline_crud(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "画布编译测试", "mode": "radio_drama"},
                )
            ).json()
            ep_id = proj["episodes"][0]["episode_id"]

            # Seed script & synthesize line 1
            seg = (
                await client.post(
                    f"/api/v1/episodes/{ep_id}/script/segment",
                    json={"raw_text": "旁白：迷雾中的灯塔。\n林默：快走！"},
                )
            ).json()
            line1_id = seg["script_ir"]["scenes"][0]["lines"][0]["line_id"]
            syn = (
                await client.post(
                    f"/api/v1/episodes/{ep_id}/script/lines/{line1_id}/synthesize",
                    json={"tts_plugin_id": "mock-tts", "run_asr_qa": False},
                )
            ).json()
            asset_id = syn["media_asset"]["media_asset_id"]

            # Seed 6-node-type Canvas from script
            canvas = (await client.post(f"/api/v1/episodes/{ep_id}/canvas/seed-from-script")).json()
            node_types = {n["type"] for n in canvas["nodes"]}
            assert node_types == {
                "script_node",
                "character_voice_node",
                "take_compare_node",
                "audio_fx_node",
                "music_sfx_node",
                "review_sticky_node",
            }

            # Attach a real BGM media asset to the music_sfx_node
            bgm_wav = generate_pcm24_wav_bytes(duration_ms=1500, freq_hz=110.0, amplitude=0.2)
            bgm_asset = (
                await client.post(
                    "/api/v1/media/ingest",
                    json={
                        "name": "悬疑底乐",
                        "kind": "bgm",
                        "audio_b64": base64.b64encode(bgm_wav).decode("ascii"),
                    },
                )
            ).json()
            for n in canvas["nodes"]:
                if n["type"] == "music_sfx_node":
                    n["data"]["media_asset_id"] = bgm_asset["media_asset_id"]
                    n["data"]["track_type"] = "bgm"
                    n["data"]["auto_ducking"] = True

            saved_canvas = await client.put(f"/api/v1/episodes/{ep_id}/canvas", json=canvas)
            assert saved_canvas.status_code == 200

            # Compile CanvasGraph -> 5-track TimelineJSON
            tl_resp = await client.post(f"/api/v1/episodes/{ep_id}/canvas/compile")
            assert tl_resp.status_code == 200, tl_resp.text
            tl = tl_resp.json()
            assert len(tl["tracks"]) == 5
            main_track = next(t for t in tl["tracks"] if t["track_type"] == "dialogue_main")
            bgm_track = next(t for t in tl["tracks"] if t["track_type"] == "bgm")
            assert len(main_track["clips"]) == 1
            assert main_track["clips"][0]["media_asset_id"] == asset_id
            # Connected audio_fx_node was compiled onto the dialogue clip
            assert len(main_track["clips"][0]["effect_chain"]) == 1
            assert main_track["clips"][0]["effect_chain"][0]["tier"] == "web_ir_preset"
            assert len(bgm_track["clips"]) == 1
            assert bgm_track["auto_ducking"]["enabled"] is True

            # Timeline GET/PUT persistence
            tl["is_magnetic"] = False
            put_tl = await client.put(f"/api/v1/episodes/{ep_id}/timeline", json=tl)
            assert put_tl.status_code == 200
            assert (await client.get(f"/api/v1/episodes/{ep_id}/timeline")).json()["is_magnetic"] is False


async def test_fx_presets_loop_audition_video_stream_and_download_proxy(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # 1) Starter presets auto-seeded + create/delete preserving raw_state_b64
            presets = (await client.get("/api/v1/fx/presets")).json()
            assert len(presets) >= 2
            raw_state = base64.b64encode(b"vst-state-demo").decode("ascii")
            created_preset = await client.post(
                "/api/v1/fx/presets",
                json={
                    "name": "录音室定制人声",
                    "category": "voice",
                    "tier": "external_vst",
                    "chain": [
                        {
                            "node_id": "vst-1",
                            "plugin_id": "mock-audio-fx",
                            "effect_name": "hall",
                            "tier": "external_vst",
                            "bypass": False,
                            "parameters": {"gain_db": -1.0},
                            "raw_state_b64": raw_state,
                        }
                    ],
                },
            )
            assert created_preset.status_code == 201
            preset_id = created_preset.json()["preset_id"]
            assert created_preset.json()["chain"][0]["raw_state_b64"] == raw_state

            # 2) Loop audition returns lightweight Opus stream (OggS)
            wav = generate_pcm24_wav_bytes(duration_ms=2000, freq_hz=330.0, amplitude=0.25)
            media = (
                await client.post(
                    "/api/v1/media/ingest",
                    json={"name": "audition_src", "kind": "dialogue_take", "audio_b64": base64.b64encode(wav).decode("ascii")},
                )
            ).json()
            aud = await client.post(
                "/api/v1/fx/audition",
                json={
                    "media_asset_id": media["media_asset_id"],
                    "start_ms": 0,
                    "duration_ms": 1500,
                    "effect_chain": [
                        {
                            "node_id": "ir-1",
                            "plugin_id": "builtin-ir",
                            "effect_name": "phone",
                            "tier": "web_ir_preset",
                            "bypass": False,
                            "parameters": {"wet_dry_mix": 0.6},
                        },
                        {
                            "node_id": "vst-1",
                            "plugin_id": "mock-audio-fx",
                            "effect_name": "hall",
                            "tier": "external_vst",
                            "bypass": False,
                            "parameters": {"gain_db": -2.0},
                        },
                    ],
                },
            )
            assert aud.status_code == 200, aud.text
            assert aud.headers["content-type"].startswith("audio/ogg")
            assert aud.content[:4] == b"OggS"

            # 3) Video upload & streaming endpoint
            fake_mp4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom"
            vid = await client.post(
                "/api/v1/media/ingest/video",
                files={"file": ("ref.mp4", fake_mp4, "video/mp4")},
            )
            assert vid.status_code == 201
            vid_id = vid.json()["media_asset_id"]
            vstream = await client.get(f"/api/v1/media/{vid_id}/stream/video")
            assert vstream.status_code == 200
            assert vstream.headers["content-type"].startswith("video/mp4")
            assert vstream.content == fake_mp4

            # 4) Safe DAW export download proxy (+ rejects traversal)
            daw = (
                await client.post(
                    "/api/v1/render/export-daw",
                    json={
                        "project_title": "dl_test",
                        "formats": ["rpp", "sesx"],
                        "timeline": {
                            "episode_id": "ep-dl",
                            "tracks": [
                                {
                                    "track_id": "t1",
                                    "name": "Main",
                                    "track_type": "dialogue_main",
                                    "clips": [
                                        {
                                            "clip_id": "c1",
                                            "media_asset_id": media["media_asset_id"],
                                            "start_ms": 0,
                                            "duration_ms": 1000,
                                        }
                                    ],
                                }
                            ],
                        },
                    },
                )
            ).json()
            dl = await client.get(daw["zip_download_path"])
            assert dl.status_code == 200
            assert dl.headers["content-type"] == "application/zip"
            bad = await client.get("/api/v1/render/download/../../etc/passwd")
            assert bad.status_code in {400, 404}

            assert (await client.delete(f"/api/v1/fx/presets/{preset_id}")).status_code == 204


async def test_full_canvas_compile_all_nodes_chains_anchored_sfx_and_sticky_notes(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "完整画布编译测试", "mode": "radio_drama"},
                )
            ).json()
            ep_id = proj["episodes"][0]["episode_id"]

            # Create 2 script lines and only synthesize line 1
            seg = (
                await client.post(
                    f"/api/v1/episodes/{ep_id}/script/segment",
                    json={"raw_text": "旁白：暴雨夜的电台。\n林默：别挂电话！"},
                )
            ).json()
            line1_id = seg["script_ir"]["scenes"][0]["lines"][0]["line_id"]
            line2_id = seg["script_ir"]["scenes"][0]["lines"][1]["line_id"]
            await client.post(
                f"/api/v1/episodes/{ep_id}/script/lines/{line1_id}/synthesize",
                json={"tts_plugin_id": "mock-tts", "run_asr_qa": False},
            )

            canvas = (await client.post(f"/api/v1/episodes/{ep_id}/canvas/seed-from-script")).json()

            # Test synthesize-node on a manually added node without line_id
            manual_synth = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/synthesize-node",
                json={
                    "node_id": "node-manual-custom",
                    "character_name": "神秘人",
                    "text": "自定义节点台词",
                    "emotion_tag": "whisper",
                    "tts_plugin_id": "mock-tts",
                    "run_asr_qa": False,
                },
            )
            assert manual_synth.status_code == 200, manual_synth.text
            assert manual_synth.json()["line_id"]
            assert len(manual_synth.json()["takes"]) == 1

            # Ingest an SFX asset
            sfx_wav = generate_pcm24_wav_bytes(duration_ms=800, freq_hz=660.0, amplitude=0.25)
            sfx_asset = (
                await client.post(
                    "/api/v1/media/ingest",
                    json={
                        "name": "雷声提示音效",
                        "kind": "sfx",
                        "audio_b64": base64.b64encode(sfx_wav).decode("ascii"),
                    },
                )
            ).json()

            # Add: manual unsynthesized overlap take, second FX (2-hop chain), anchored SFX + FX3
            take1_node_id = f"node-take-{line1_id}"
            take2_node_id = f"node-take-{line2_id}"
            fx1_node_id = "node-fx-hall"
            fx2_node_id = "node-fx-phone-2"
            fx3_node_id = "node-fx-sfx-3"
            sfx_node_id = "node-sfx-thunder"
            overlap_node_id = "node-take-overlap-manual"
            sticky_node_id = "node-sticky-1"

            canvas["nodes"].extend(
                [
                    {
                        "id": overlap_node_id,
                        "type": "take_compare_node",
                        "position": {"x": 420, "y": 560},
                        "data": {
                            "character_name": "苏珊",
                            "text": "等等，我也听到了！",
                            "emotion_tag": "tense",
                            "takes": [],
                            "track_target": "dialogue_overlap",
                        },
                    },
                    {
                        "id": fx2_node_id,
                        "type": "audio_fx_node",
                        "position": {"x": 1080, "y": 120},
                        "data": {
                            "label": "电话预设",
                            "preset": "phone",
                            "tier": "web_ir_preset",
                            "plugin_id": "builtin-ir",
                            "parameters": {"wet_dry_mix": 0.55},
                        },
                    },
                    {
                        "id": sfx_node_id,
                        "type": "music_sfx_node",
                        "position": {"x": 820, "y": 620},
                        "data": {
                            "label": "雷声锚定音效",
                            "track_type": "sfx_anchored",
                            "media_asset_id": sfx_asset["media_asset_id"],
                            "duration_ms": 800,
                            "start_ms": 0,
                        },
                    },
                    {
                        "id": fx3_node_id,
                        "type": "audio_fx_node",
                        "position": {"x": 1080, "y": 620},
                        "data": {
                            "label": "门外隔墙",
                            "preset": "behind_wall",
                            "tier": "web_ir_preset",
                            "plugin_id": "builtin-ir",
                            "parameters": {"wet_dry_mix": 0.6},
                        },
                    },
                ]
            )
            # Update sticky note text
            for n in canvas["nodes"]:
                if n["id"] == sticky_node_id:
                    n["data"]["note"] = "此处注意雨声转场平滑"

            canvas["edges"].extend(
                [
                    # Multi-hop FX chain: take1 -> fx1 -> fx2
                    {"id": "e-fx1-fx2", "source": fx1_node_id, "target": fx2_node_id, "animated": True},
                    # Overlap connected to take1
                    {"id": "e-t1-ov", "source": take1_node_id, "target": overlap_node_id, "animated": True},
                    # Anchored SFX wired to take2 + FX3 wired to SFX
                    {"id": "e-t2-sfx", "source": take2_node_id, "target": sfx_node_id, "animated": True},
                    {"id": "e-sfx-fx3", "source": sfx_node_id, "target": fx3_node_id, "animated": True},
                    # Sticky note wired to take1
                    {"id": "e-t1-sticky", "source": take1_node_id, "target": sticky_node_id, "animated": True},
                ]
            )

            put_res = await client.put(f"/api/v1/episodes/{ep_id}/canvas", json=canvas)
            assert put_res.status_code == 200

            # First compile with auto_synthesize_missing + sync_review_notes
            tl1_resp = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/compile",
                json={"auto_synthesize_missing": True, "sync_review_notes": True},
            )
            assert tl1_resp.status_code == 200, tl1_resp.text
            tl1 = tl1_resp.json()

            main_track = next(t for t in tl1["tracks"] if t["track_type"] == "dialogue_main")
            overlap_track = next(t for t in tl1["tracks"] if t["track_type"] == "dialogue_overlap")
            sfx_track = next(t for t in tl1["tracks"] if t["track_type"] == "sfx_anchored")

            # Both script lines (including previously unsynthesized line2) compiled on main
            assert len(main_track["clips"]) == 2
            # Manual unsynthesized overlap node was auto-synthesized onto dialogue_overlap
            assert len(overlap_track["clips"]) == 1

            take1_clip = next(c for c in main_track["clips"] if c["linked_line_id"] == line1_id)
            take2_clip = next(c for c in main_track["clips"] if c["linked_line_id"] == line2_id)

            # 2-hop FX chain compiled onto take1
            assert len(take1_clip["effect_chain"]) == 2
            assert [fx["effect_name"] for fx in take1_clip["effect_chain"]] == ["hall", "phone"]

            # Anchored SFX matches take2 start_ms and includes FX3
            assert len(sfx_track["clips"]) == 1
            sfx_clip = sfx_track["clips"][0]
            assert sfx_clip["start_ms"] == take2_clip["start_ms"]
            assert len(sfx_clip["effect_chain"]) == 1
            assert sfx_clip["effect_chain"][0]["effect_name"] == "behind_wall"

            # Sticky note synced deterministically to draft annotations
            anns1 = (await client.get(f"/api/v1/review/episodes/{ep_id}/annotations")).json()
            sticky_anns1 = [a for a in anns1 if a["comment"] == "此处注意雨声转场平滑"]
            assert len(sticky_anns1) == 1
            assert sticky_anns1[0]["timestamp_ms"] == take1_clip["start_ms"]
            assert sticky_anns1[0]["linked_clip_id"] == take1_clip["clip_id"]
            assert sticky_anns1[0]["stage"] == "draft"

            # Second compile must NOT duplicate the sticky note annotation
            tl2_resp = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/compile",
                json={"auto_synthesize_missing": True, "sync_review_notes": True},
            )
            assert tl2_resp.status_code == 200
            anns2 = (await client.get(f"/api/v1/review/episodes/{ep_id}/annotations")).json()
            sticky_anns2 = [a for a in anns2 if a["comment"] == "此处注意雨声转场平滑"]
            assert len(sticky_anns2) == 1
