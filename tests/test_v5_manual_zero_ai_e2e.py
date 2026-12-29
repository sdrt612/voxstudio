"""Phase A E2E test: pure manual zero-AI production pipeline from blank project to -23 LUFS delivery ZIP."""
from __future__ import annotations

import base64
import io
import math
import struct
import wave
import zipfile
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

from app.core.config import Settings
from app.main import create_app


def _make_sine_wav(freq: float = 440.0, dur_s: float = 1.2, sr: int = 48000, amp: float = 0.25) -> bytes:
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


@pytest.mark.asyncio
async def test_pure_manual_zero_ai_full_pipeline(tmp_path: Path) -> None:
    db_file = tmp_path / "manual_zero_ai.db"
    cfg = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{db_file}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=False,
        auth_mode="single_user",
        require_auth=False,
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # 1) Disable ALL plugin rows so literally zero AI engines are active
            plugins = (await client.get("/api/v1/plugins")).json()
            for p in plugins:
                if p.get("enabled"):
                    resp = await client.patch(
                        f"/api/v1/plugins/{p['plugin_id']}",
                        json={"enabled": False},
                    )
                    assert resp.status_code == 200
            still_enabled = [
                p for p in (await client.get("/api/v1/plugins")).json() if p.get("enabled")
            ]
            assert still_enabled == [], f"Expected zero enabled AI plugins, got: {still_enabled}"

            # 2) Create blank project + blank EP01 without calling any AI
            proj_resp = await client.post(
                "/api/v1/projects",
                json={
                    "title": "纯人工广播剧测试",
                    "mode": "radio_drama",
                    "description": "零 AI 手动全链路验收",
                    "create_initial_episode": True,
                    "initial_episode_title": "第 1 集",
                },
            )
            assert proj_resp.status_code in (200, 201), proj_resp.text
            proj = proj_resp.json()
            proj_id = proj["project_id"]
            ep_id = proj["episodes"][0]["episode_id"]

            # 3) Upload local WAV as Take 1 (dialogue), simulate mic recording as Take 2, and add a reusable SFX
            wav_take1 = _make_sine_wav(freq=330.0, dur_s=1.5)
            wav_take2 = _make_sine_wav(freq=440.0, dur_s=1.4)
            wav_sfx = _make_sine_wav(freq=880.0, dur_s=0.8, amp=0.15)

            up1 = await client.post(
                "/api/v1/media/ingest/upload",
                data={"name": "林夏-本地录音Take1", "kind": "dialogue_take", "project_id": proj_id},
                files={"file": ("take1.wav", wav_take1, "audio/wav")},
            )
            assert up1.status_code in (200, 201), up1.text
            asset_t1 = up1.json()

            up2 = await client.post(
                "/api/v1/media/ingest",
                json={
                    "name": "林夏-现场直录Take2",
                    "kind": "dialogue_take",
                    "project_id": proj_id,
                    "audio_b64": base64.b64encode(wav_take2).decode("ascii"),
                },
            )
            assert up2.status_code in (200, 201), up2.text
            asset_t2 = up2.json()

            up_sfx = await client.post(
                "/api/v1/media/ingest/upload",
                data={"name": "木门轻响SFX", "kind": "sfx", "reusable": "true"},
                files={"file": ("door.wav", wav_sfx, "audio/wav")},
            )
            assert up_sfx.status_code in (200, 201), up_sfx.text
            asset_sfx = up_sfx.json()

            # 4) Manually create character and save ScriptIR with both Take 1 and Take 2 intact
            ch_resp = await client.post(
                f"/api/v1/projects/{proj_id}/characters",
                json={"name": "林夏", "voice_asset_id": asset_t1["media_asset_id"]},
            )
            assert ch_resp.status_code in (200, 201), ch_resp.text
            char_id = ch_resp.json()["character_id"]

            script_ir = {
                "episode_id": ep_id,
                "characters": [],
                "version": 1,
                "scenes": [
                    {
                        "scene_id": "sc-manual-1",
                        "title": "第一场·雨夜",
                        "lines": [
                            {
                                "line_id": "ln-manual-1",
                                "character_id": char_id,
                                "text": "门外是谁？",
                                "emotion_tag": "tense",
                                "active_take_id": "take-2",
                                "takes": [
                                    {
                                        "take_id": "take-1",
                                        "plugin_id": "human-upload",
                                        "media_asset_id": asset_t1["media_asset_id"],
                                        "duration_ms": asset_t1["duration_ms"],
                                    },
                                    {
                                        "take_id": "take-2",
                                        "plugin_id": "human-mic",
                                        "media_asset_id": asset_t2["media_asset_id"],
                                        "duration_ms": asset_t2["duration_ms"],
                                    },
                                ],
                            }
                        ],
                    }
                ],
            }
            sc_save = await client.put(f"/api/v1/episodes/{ep_id}/script", json=script_ir)
            assert sc_save.status_code == 200, sc_save.text
            loaded_script = (await client.get(f"/api/v1/episodes/{ep_id}/script")).json()
            assert len(loaded_script["scenes"][0]["lines"][0]["takes"]) == 2

            # 5) Manually arrange dialogue + reusable SFX onto TimelineJSON
            sfx_hits = (await client.get("/api/v1/media", params={"kind": "sfx", "reusable_only": True})).json()
            assert any(h["media_asset_id"] == asset_sfx["media_asset_id"] for h in sfx_hits)

            tl_payload = {
                "episode_id": ep_id,
                "sample_rate": 48000,
                "bit_depth": 24,
                "is_magnetic": True,
                "tracks": [
                    {
                        "track_id": "tr-dial",
                        "name": "主对白",
                        "track_type": "dialogue_main",
                        "clips": [
                            {
                                "clip_id": "cl-1",
                                "media_asset_id": asset_t2["media_asset_id"],
                                "linked_line_id": "ln-manual-1",
                                "start_ms": 0,
                                "duration_ms": min(1200, asset_t2["duration_ms"]),
                                "fade_in_ms": 20,
                                "fade_out_ms": 30,
                            }
                        ],
                    },
                    {
                        "track_id": "tr-sfx",
                        "name": "锚定音效",
                        "track_type": "sfx_anchored",
                        "clips": [
                            {
                                "clip_id": "cl-sfx-1",
                                "media_asset_id": asset_sfx["media_asset_id"],
                                "start_ms": 200,
                                "duration_ms": min(700, asset_sfx["duration_ms"]),
                                "gain_db": -6.0,
                            }
                        ],
                    },
                ],
            }
            tl_save = await client.put(f"/api/v1/episodes/{ep_id}/timeline", json=tl_payload)
            assert tl_save.status_code == 200, tl_save.text

            # 6) Manual review annotation & resolve & advance stage
            ann = await client.post(
                f"/api/v1/review/episodes/{ep_id}/annotations",
                json={
                    "stage": "draft",
                    "timestamp_ms": 200,
                    "comment": "木门音效电平略大，已人工下调至 -6dB",
                    "linked_line_id": "ln-manual-1",
                },
            )
            assert ann.status_code in (200, 201), ann.text
            ann_id = ann.json()["annotation_id"]
            res_ann = await client.patch(
                f"/api/v1/review/episodes/{ep_id}/annotations/{ann_id}",
                json={"status": "resolved"},
            )
            assert res_ann.status_code == 200, res_ann.text

            # 7) Render -23 LUFS master WAV and build delivery package ZIP with ZERO AI plugins
            rend = await client.post(
                "/api/v1/render/timeline",
                json={
                    "timeline": {**tl_payload, "loudness_preset": "broadcast_ebu"},
                    "project_id": proj_id,
                    "output_name": "纯人工母带",
                },
            )
            assert rend.status_code in (200, 201, 202), rend.text
            rend_data = rend.json()
            assert rend_data.get("output_media_asset_id") or rend_data.get("job_id") or rend_data.get("render_id")

            pkg = await client.post(f"/api/v1/render/episodes/{ep_id}/delivery-package")
            assert pkg.status_code == 200, pkg.text
            pkg_meta = pkg.json()
            delivery_id = pkg_meta["delivery_id"]

            dl = await client.get(f"/api/v1/render/episodes/{ep_id}/delivery-package/{delivery_id}")
            assert dl.status_code == 200, dl.text
            with zipfile.ZipFile(io.BytesIO(dl.content), "r") as zf:
                names = zf.namelist()
                assert any(n.endswith(".wav") for n in names), names
                assert any(n.endswith(".m4a") or n.endswith(".mp3") for n in names), names
                assert any(n.endswith(".srt") for n in names), names
                assert any(n.endswith(".pdf") for n in names), names
