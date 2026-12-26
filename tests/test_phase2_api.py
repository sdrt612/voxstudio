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
            database_url=f"sqlite+aiosqlite:///{tmp_path / 'phase2.db'}",
            storage_backend="memory",
            limiter_backend="memory",
            enable_builtin_mocks=True,
        )
    )


async def test_projects_episodes_snapshots_and_character_bible(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            for mode in ("audiobook", "radio_drama", "video_dubbing"):
                r = await client.post(
                    "/api/v1/projects",
                    json={"title": f"测试项目-{mode}", "mode": mode, "description": "desc"},
                )
                assert r.status_code == 201, r.text
                assert r.json()["mode"] == mode
                assert len(r.json()["episodes"]) == 1

            projects = (await client.get("/api/v1/projects")).json()
            assert len(projects) == 3
            proj = projects[0]
            pid = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]

            # Update episode review stage & script baseline
            upd = await client.patch(
                f"/api/v1/projects/{pid}/episodes/{ep_id}",
                json={"review_stage": "review_1", "script_ir": {"version": 1, "marker": "baseline"}},
            )
            assert upd.status_code == 200
            assert upd.json()["review_stage"] == "review_1"

            # Save snapshot v1
            snap = await client.post(
                f"/api/v1/projects/{pid}/episodes/{ep_id}/snapshots",
                json={"label": "初稿基线"},
            )
            assert snap.status_code == 201
            snap_id = snap.json()["snapshot_id"]
            assert snap.json()["version_number"] == 1

            # Mutate episode
            await client.patch(
                f"/api/v1/projects/{pid}/episodes/{ep_id}",
                json={"review_stage": "review_3", "script_ir": {"version": 2, "marker": "mutated"}},
            )

            # Restore snapshot v1 non-destructively
            restored = await client.post(
                f"/api/v1/projects/{pid}/episodes/{ep_id}/snapshots/{snap_id}/restore"
            )
            assert restored.status_code == 200
            assert restored.json()["review_stage"] == "review_1"
            assert restored.json()["script_ir"]["marker"] == "baseline"
            assert len(restored.json()["snapshots"]) == 1

            # Character Bible CRUD
            ch = await client.post(
                f"/api/v1/projects/{pid}/characters",
                json={
                    "name": "陈默",
                    "aliases": ["旁白"],
                    "preferred_tts_plugin_id": "mock-tts",
                },
            )
            assert ch.status_code == 201
            cid = ch.json()["character_id"]

            ch_upd = await client.patch(
                f"/api/v1/projects/{pid}/characters/{cid}",
                json={"aliases": ["旁白", "老陈"]},
            )
            assert ch_upd.status_code == 200
            assert "老陈" in ch_upd.json()["aliases"]

            del_ch = await client.delete(f"/api/v1/projects/{pid}/characters/{cid}")
            assert del_ch.status_code == 204


async def test_media_library_rights_opus_streaming_and_unified_search(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            wav = generate_pcm24_wav_bytes(duration_ms=700, freq_hz=330.0, amplitude=0.25)
            created = await client.post(
                "/api/v1/media/ingest",
                json={
                    "name": "深夜海浪母带",
                    "kind": "sfx",
                    "audio_b64": base64.b64encode(wav).decode("ascii"),
                    "copyright": {
                        "source": "internal",
                        "license_type": "royalty_free",
                        "attribution": "",
                        "commercial_allowed": True,
                        "tags": ["海浪", "ocean"],
                    },
                },
            )
            assert created.status_code == 201, created.text
            aid = created.json()["media_asset_id"]

            # Update voice rights
            patched = await client.patch(
                f"/api/v1/media/{aid}",
                json={
                    "voice_rights": {
                        "licensor": "星声工作室",
                        "allowed_programs": ["radio_drama"],
                        "notes": "内部授权测试",
                    }
                },
            )
            assert patched.status_code == 200
            assert patched.json()["voice_rights"]["licensor"] == "星声工作室"

            # Stream Opus preview (never master.wav)
            stream = await client.get(f"/api/v1/media/{aid}/stream/preview")
            assert stream.status_code == 200
            assert stream.headers["content-type"].startswith("audio/ogg")
            assert stream.content[:4] == b"OggS"

            # Unified search hits both local DB and MediaSearchPlugin
            search = await client.post(
                "/api/v1/media/search",
                json={"query": "海浪", "kinds": ["sfx"], "limit": 5},
            )
            assert search.status_code == 200
            sdata = search.json()
            assert len(sdata["local_assets"]) == 1
            assert len(sdata["plugin_hits"]) >= 1
            assert sdata["plugin_id"] == "mock-media-search"

            # Delete cleans up DB row
            deleted = await client.delete(f"/api/v1/media/{aid}")
            assert deleted.status_code == 204
            assert (await client.get(f"/api/v1/media/{aid}")).status_code == 404


async def test_script_studio_segment_pinyin_synthesize_and_asr_diff(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            proj = (
                await client.post(
                    "/api/v1/projects",
                    json={"title": "剧本台测试", "mode": "radio_drama"},
                )
            ).json()
            ep_id = proj["episodes"][0]["episode_id"]

            # 1) LLM segment script and auto-create characters
            seg = await client.post(
                f"/api/v1/episodes/{ep_id}/script/segment",
                json={
                    "raw_text": "旁白：重重迷雾笼罩灯塔。\n林默：快锁门！",
                    "auto_create_characters": True,
                },
            )
            assert seg.status_code == 200, seg.text
            ir = seg.json()["script_ir"]
            assert len(ir["characters"]) == 2
            line1 = ir["scenes"][0]["lines"][0]
            assert line1["character_id"]

            # 2) Save pinyin override on line 1
            line1["pinyin_overrides"] = [{"char_index": 0, "text": "重", "pinyin": "chong2"}]
            saved = await client.put(f"/api/v1/episodes/{ep_id}/script", json=ir)
            assert saved.status_code == 200

            # 3) Synthesize line 1 (clean ASR pass)
            syn1 = await client.post(
                f"/api/v1/episodes/{ep_id}/script/lines/{line1['line_id']}/synthesize",
                json={"tts_plugin_id": "mock-tts", "run_asr_qa": True},
            )
            assert syn1.status_code == 200, syn1.text
            assert syn1.json()["qa_report"]["status"] == "pass"
            assert len(syn1.json()["line"]["takes"]) == 1

            # 4) Re-synthesize line 1 simulating ASR diff error (Take 2)
            syn2 = await client.post(
                f"/api/v1/episodes/{ep_id}/script/lines/{line1['line_id']}/synthesize",
                json={
                    "tts_plugin_id": "mock-tts",
                    "run_asr_qa": True,
                    "simulate_asr_error": True,
                },
            )
            assert syn2.status_code == 200
            assert syn2.json()["qa_report"]["cer"] > 0
            assert len(syn2.json()["qa_report"]["diffs"]) > 0
            assert len(syn2.json()["line"]["takes"]) == 2

            # 5) Synthesize remaining missing lines
            batch = await client.post(
                f"/api/v1/episodes/{ep_id}/script/synthesize-all",
                json={"only_missing": True, "run_asr_qa": True},
            )
            assert batch.status_code == 200
            assert batch.json()["synthesized_count"] == 1
