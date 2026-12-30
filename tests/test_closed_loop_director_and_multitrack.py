from __future__ import annotations

import asyncio
import math
from pathlib import Path
from typing import Any

import httpx
import numpy as np
import soundfile as sf

from app.core.config import Settings
from app.main import create_app
from vox_contracts import (
    AudioClip,
    CanvasGraph,
    CanvasNode,
    CanvasNodeType,
    LoudnessPreset,
    PanEnvelopePoint,
    TimelineJSON,
    TimelineTrack,
    TrackType,
    XYPosition,
)
from vox_media_worker import (
    apply_rate_stretch,
    apply_stereo_pan,
    read_wav_float32,
    render_timeline,
)
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes


def _make_app(tmp_path: Path, **overrides: Any):
    params: dict[str, Any] = {
        "database_url": f"sqlite+aiosqlite:///{tmp_path / 'closed_loop.db'}",
        "storage_backend": "memory",
        "limiter_backend": "memory",
        "enable_builtin_mocks": True,
        "celery_broker_enabled": False,
        "plugin_secret_key": "test-closed-loop-secret-key-0123456789abcdef",
    }
    params.update(overrides)
    return create_app(settings=Settings(**params))


async def _wait_job(client: httpx.AsyncClient, job_id: str, timeout_s: float = 20.0) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout_s
    while loop.time() < deadline:
        r = await client.get(f"/api/v1/jobs/{job_id}")
        assert r.status_code == 200
        d = r.json()
        if d["status"] in {"succeeded", "failed"}:
            return d
        await asyncio.sleep(0.05)
    raise AssertionError(f"Job {job_id} timed out")


def test_contracts_roundtrip_closed_loop_fields() -> None:
    node = CanvasNode(
        id="n-1",
        type=CanvasNodeType.SCENE_GROUP_NODE,
        position=XYPosition(x=100, y=40),
        parent_id=None,
        generated_by="ai_agent",
        locked=True,
        data={"title": "第一场"},
    )
    graph = CanvasGraph(episode_id="ep-1", nodes=[node])
    reparsed_g = CanvasGraph.model_validate(graph.model_dump(mode="json"))
    assert reparsed_g.nodes[0].type == CanvasNodeType.SCENE_GROUP_NODE
    assert reparsed_g.nodes[0].generated_by == "ai_agent"
    assert reparsed_g.nodes[0].locked is True

    tl = TimelineJSON(
        episode_id="ep-1",
        tracks=[
            TimelineTrack(
                track_id="trk-1",
                name="主对白",
                track_type=TrackType.DIALOGUE_MAIN,
                pan=-0.35,
                collapsed=True,
                clips=[
                    AudioClip(
                        clip_id="c1",
                        media_asset_id="a1",
                        start_ms=0,
                        duration_ms=1000,
                        pan=0.4,
                        playback_rate=1.15,
                        pan_envelope=[PanEnvelopePoint(offset_ms=0, pan=-0.5), PanEnvelopePoint(offset_ms=500, pan=0.5)],
                        anchor_clip_id="c0",
                        source_node_id="node-take-1",
                        group_id="grp-1",
                    )
                ],
            )
        ],
    )
    reparsed_tl = TimelineJSON.model_validate(tl.model_dump(mode="json"))
    c1 = reparsed_tl.tracks[0].clips[0]
    assert reparsed_tl.tracks[0].pan == -0.35
    assert reparsed_tl.tracks[0].collapsed is True
    assert c1.pan == 0.4 and c1.playback_rate == 1.15
    assert c1.anchor_clip_id == "c0" and c1.source_node_id == "node-take-1" and c1.group_id == "grp-1"
    assert len(c1.pan_envelope) == 2


async def test_dsp_equal_power_pan_crossfade_and_rate_stretch() -> None:
    sr = 48000
    t = np.linspace(0, 0.5, int(sr * 0.5), endpoint=False, dtype=np.float32)
    mono = 0.25 * np.sin(2 * np.pi * 440.0 * t)
    stereo = np.repeat(mono[:, None], 2, axis=1)

    left_panned = apply_stereo_pan(stereo, sr, pan=-1.0)
    assert float(np.sqrt(np.mean(left_panned[:, 0] ** 2))) > 0.1
    assert float(np.sqrt(np.mean(left_panned[:, 1] ** 2))) < 1e-4

    right_panned = apply_stereo_pan(stereo, sr, pan=1.0)
    assert float(np.sqrt(np.mean(right_panned[:, 1] ** 2))) > 0.1
    assert float(np.sqrt(np.mean(right_panned[:, 0] ** 2))) < 1e-4

    center_panned = apply_stereo_pan(stereo, sr, pan=0.0)
    np.testing.assert_allclose(center_panned[:, 0], center_panned[:, 1], atol=1e-5)

    # Pitch-preserving rate stretch (1.2x -> shorter duration)
    stretched = apply_rate_stretch(stereo, sr, 1.2)
    expected_len = int(round(stereo.shape[0] / 1.2))
    assert abs(stretched.shape[0] - expected_len) < int(sr * 0.04)

    # Renderer end-to-end: same-track overlap auto equal-power crossfade + clip pan
    wav_a = generate_pcm24_wav_bytes(duration_ms=600, freq_hz=220.0, amplitude=0.2)
    wav_b = generate_pcm24_wav_bytes(duration_ms=600, freq_hz=440.0, amplitude=0.2)
    assets = {"a": wav_a, "b": wav_b}
    tl = TimelineJSON(
        episode_id="ep-dsp",
        loudness_preset=LoudnessPreset.BROADCAST_EBU,
        tracks=[
            TimelineTrack(
                track_id="t1",
                name="Main",
                track_type=TrackType.DIALOGUE_MAIN,
                clips=[
                    AudioClip(clip_id="c1", media_asset_id="a", start_ms=0, duration_ms=600, pan=-0.9, fade_in_ms=10, fade_out_ms=10),
                    AudioClip(clip_id="c2", media_asset_id="b", start_ms=450, duration_ms=600, pan=0.9, fade_in_ms=10, fade_out_ms=10),
                ],
            )
        ],
    )

    async def _loader(aid: str) -> bytes:
        return assets[aid]

    out_wav, report = await render_timeline(tl, _loader, skip_loudness_norm=True)
    assert report.clips_rendered == 2
    rendered, out_sr = read_wav_float32(out_wav)
    assert out_sr == 48000 and rendered.shape[1] == 2
    # First 300ms predominantly Left; last 300ms predominantly Right
    head_l = float(np.sqrt(np.mean(rendered[: int(out_sr * 0.3), 0] ** 2)))
    head_r = float(np.sqrt(np.mean(rendered[: int(out_sr * 0.3), 1] ** 2)))
    tail_l = float(np.sqrt(np.mean(rendered[-int(out_sr * 0.3) :, 0] ** 2)))
    tail_r = float(np.sqrt(np.mean(rendered[-int(out_sr * 0.3) :, 1] ** 2)))
    assert head_l > head_r * 3
    assert tail_r > tail_l * 3
    # No clipping spike in overlap crossfade region [450ms, 600ms]
    ov = rendered[int(out_sr * 0.45) : int(out_sr * 0.6)]
    assert float(np.max(np.abs(ov))) < 0.95


async def test_ai_director_locked_preservation_materialize_and_incremental_diff(tmp_path: Path) -> None:
    app = _make_app(tmp_path)
    async with app.router.lifespan_context(app):
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            proj = (
                await client.post("/api/v1/projects", json={"title": "闭环工作流测试", "mode": "radio_drama"})
            ).json()
            ep_id = proj["episodes"][0]["episode_id"]

            # Seed rich two-scene script with contextual acoustic cues & SFX
            await client.put(
                f"/api/v1/episodes/{ep_id}/script",
                json={
                    "episode_id": ep_id,
                    "characters": [
                        {"character_id": "char-lin", "name": "林默", "preferred_tts_plugin_id": "mock-tts"},
                        {"character_id": "char-su", "name": "苏棠", "preferred_tts_plugin_id": "mock-tts"},
                    ],
                    "scenes": [
                        {
                            "scene_id": "sc-1",
                            "title": "电话亭通话",
                            "lines": [
                                {
                                    "line_id": "ln-1",
                                    "character_id": "char-lin",
                                    "text": "喂，电话信号不太稳，外面突然响起雷声，左侧传来脚步声。",
                                    "emotion_tag": "tense",
                                    "sfx_hints": ["雷声"],
                                },
                                {
                                    "line_id": "ln-2",
                                    "character_id": "char-su",
                                    "text": "——别说话！推开木门快进来！",
                                    "emotion_tag": "angry",
                                    "sfx_hints": ["推开木门"],
                                },
                            ],
                        },
                        {
                            "scene_id": "sc-2",
                            "title": "车内撤离",
                            "lines": [
                                {
                                    "line_id": "ln-3",
                                    "character_id": "char-lin",
                                    "text": "车内安全了，右侧窗外都是雨声。",
                                    "emotion_tag": "neutral",
                                }
                            ],
                        },
                    ],
                },
            )

            # 1) AI Sound Director generates scene-grouped canvas
            gen = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/ai-generate",
                json={"preserve_locked": True, "auto_bind_assets": True},
            )
            assert gen.status_code == 200, gen.text
            gdata = gen.json()
            assert gdata["stats"]["scenes"] == 2
            assert gdata["stats"]["fx_nodes"] == 2
            assert gdata["stats"]["bgm_nodes"] == 2
            assert gdata["stats"]["room_tone_nodes"] == 2
            assert gdata["stats"]["sfx_nodes"] >= 2
            assert gdata["stats"]["sticky_notes"] >= 1

            nodes = gdata["canvas"]["nodes"]
            # React Flow invariant: every scene_group_node must precede its children
            seen_ids: set[str] = set()
            for n in nodes:
                if n.get("parent_id"):
                    assert n["parent_id"] in seen_ids, f"Parent {n['parent_id']} must precede child {n['id']}"
                seen_ids.add(n["id"])

            fx_presets = {n["data"]["preset"] for n in nodes if n["type"] == "audio_fx_node"}
            assert "phone" in fx_presets
            assert "car" in fx_presets

            # Check overlap detection, spatial pan, and locked-node preservation
            ln1_node = next(n for n in nodes if n["id"] == "node-take-ln-1")
            ln2_node = next(n for n in nodes if n["id"] == "node-take-ln-2")
            assert ln1_node["data"]["pan"] < 0
            assert ln2_node["data"]["track_target"] == "dialogue_overlap"

            # Lock ln1 with custom text and re-run AI generation -> must NOT be overwritten
            ln1_node["locked"] = True
            ln1_node["data"]["text"] = "人工微调锁定台词"
            await client.put(f"/api/v1/episodes/{ep_id}/canvas", json=gdata["canvas"])
            regen = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/ai-generate",
                json={"preserve_locked": True, "auto_bind_assets": True},
            )
            assert regen.status_code == 200
            assert regen.json()["stats"]["preserved_locked"] >= 1
            regen_ln1 = next(n for n in regen.json()["canvas"]["nodes"] if n["id"] == "node-take-ln-1")
            assert regen_ln1["locked"] is True
            assert regen_ln1["data"]["text"] == "人工微调锁定台词"

            # 2) Batch Materialize turns pending dialogue + BGM/SFX/RoomTone nodes green
            mat_resp = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/materialize",
                json={"auto_generate_music_fallback": True, "async_mode": True},
            )
            assert mat_resp.status_code == 202, mat_resp.text
            mat_done = await _wait_job(client, mat_resp.json()["job_id"])
            assert mat_done["status"] == "succeeded", mat_done
            assert mat_done["result"]["failed_count"] == 0
            canvas_ready = mat_done["result"]["canvas"]
            for n in canvas_ready["nodes"]:
                if n["type"] == "take_compare_node":
                    assert len(n["data"]["takes"]) >= 1
                    assert n["data"]["status"] == "ready"
                elif n["type"] == "music_sfx_node":
                    # No library asset matches in this test env, so nodes stay unbound.
                    # They must be reported as "pending" (awaiting manual bind/upload),
                    # never "error" -- a missing library hit is not a failure.
                    if n["data"].get("media_asset_id"):
                        assert n["data"]["status"] == "ready"
                    else:
                        assert n["data"]["status"] == "pending"
                        assert n["data"].get("error_message")

            # 3) Initial compile stamps source_node_id & anchor_clip_id
            comp1 = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/compile",
                json={"mode": "replace", "sync_review_notes": True},
            )
            assert comp1.status_code == 200, comp1.text
            tl1 = comp1.json()
            main_clips = next(t for t in tl1["tracks"] if t["track_type"] == "dialogue_main")["clips"]
            sfx_clips = next(t for t in tl1["tracks"] if t["track_type"] == "sfx_anchored")["clips"]
            assert any(c.get("source_node_id") == "node-take-ln-1" for c in main_clips)
            assert any(c.get("anchor_clip_id") for c in sfx_clips)

            # Simulate manual edits on timeline (custom gain/pan/envelope + manual clip)
            main_clips[0]["gain_db"] = 3.5
            main_clips[0]["pan"] = 0.65
            main_clips[0]["source_offset_ms"] = 50
            main_clips[0]["volume_envelope"] = [{"offset_ms": 0, "gain_db": -2.0}]
            orig_asset_id = main_clips[0]["media_asset_id"]
            manual_clip = {
                "clip_id": "clip-manual-keep",
                "media_asset_id": orig_asset_id,
                "linked_line_id": None,
                "start_ms": 1500,
                "duration_ms": 300,
                "gain_db": -4.0,
                "fade_in_ms": 10,
                "fade_out_ms": 10,
                "source_node_id": None,
            }
            next(t for t in tl1["tracks"] if t["track_type"] == "dialogue_overlap")["clips"].append(manual_clip)
            await client.put(f"/api/v1/episodes/{ep_id}/timeline", json=tl1)

            # Draw a new Take on node-take-ln-1 on canvas
            syn2 = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/synthesize-node",
                json={"node_id": "node-take-ln-1", "line_id": "ln-1", "text": "人工微调锁定台词", "tts_plugin_id": "mock-tts"},
            )
            assert syn2.status_code == 200
            new_asset_id = syn2.json()["media_asset"]["media_asset_id"]

            # 4) Diff preview reports 1 updated Take & preserved manual edits
            diff = (await client.post(f"/api/v1/episodes/{ep_id}/canvas/diff", json={})).json()
            assert len(diff["updated_takes"]) == 1
            assert diff["preserved_manual_edits"] >= 4

            # Incremental sync updates Take while keeping manual gain/pan/offset/envelope & manual clip
            comp2 = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/compile",
                json={"mode": "incremental", "sync_review_notes": False},
            )
            assert comp2.status_code == 200
            tl2 = comp2.json()
            merged_ln1 = next(
                c for t in tl2["tracks"] if t["track_type"] == "dialogue_main"
                for c in t["clips"] if c.get("source_node_id") == "node-take-ln-1"
            )
            assert merged_ln1["media_asset_id"] == new_asset_id
            assert merged_ln1["gain_db"] == 3.5
            assert merged_ln1["pan"] == 0.65
            assert merged_ln1["source_offset_ms"] == 50
            assert len(merged_ln1["volume_envelope"]) == 1
            assert any(
                c["clip_id"] == "clip-manual-keep"
                for t in tl2["tracks"] if t["track_type"] == "dialogue_overlap"
                for c in t["clips"]
            )

            # 5) Single-node hot update back to timeline
            hot = await client.post(
                f"/api/v1/episodes/{ep_id}/canvas/nodes/node-take-ln-1/sync-to-timeline",
                json={"preserve_trim": True},
            )
            assert hot.status_code == 200, hot.text
            assert merged_ln1["clip_id"] in hot.json()["updated_clip_ids"]
