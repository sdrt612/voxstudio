from __future__ import annotations

import io
import json
import subprocess
import tempfile
import zipfile
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.core.config import Settings
from app.main import create_app
from app.services.delivery_package import (
    build_delivery_package_zip,
    extract_chapters_ffmetadata,
    generate_srt_and_lrc,
)
from app.services.media_tagging import build_asset_content_tags, build_human_asset_name
from vox_contracts import (
    AssetKind,
    AudioClip,
    CharacterBible,
    LineTake,
    LoudnessPreset,
    ReviewAnnotation,
    ScriptIR,
    ScriptLine,
    ScriptScene,
    TimelineJSON,
    TimelineTrack,
    TrackType,
)
from vox_media_worker import write_wav_pcm24
from vox_plugin_sdk.siliconflow import _compute_qa_report


def _sine_wav_bytes(duration_s: float = 4.0, freq: float = 220.0, amp: float = 0.15, sr: int = 48000) -> bytes:
    t = np.linspace(0, duration_s, int(sr * duration_s), endpoint=False, dtype=np.float32)
    wave = (amp * np.sin(2.0 * np.pi * freq * t)).astype(np.float32)
    stereo = np.stack([wave, wave], axis=1)
    return write_wav_pcm24(stereo, sr)


def _sample_script_and_timeline() -> tuple[ScriptIR, TimelineJSON]:
    ir = ScriptIR(
        episode_id="ep-audit",
        characters=[
            CharacterBible(character_id="c1", name="林夏"),
            CharacterBible(character_id="c2", name="陈默"),
        ],
        scenes=[
            ScriptScene(
                scene_id="s1",
                title="第一幕：雨夜钟表铺",
                lines=[
                    ScriptLine(
                        line_id="l1",
                        character_id="c1",
                        text="陈队，茶水彻底凉透了。",
                        takes=[LineTake(take_id="t1", plugin_id="minimax-tts", media_asset_id="asset-d1", duration_ms=2200)],
                        active_take_id="t1",
                    )
                ],
            ),
            ScriptScene(
                scene_id="s2",
                title="第二幕：十点钟的语音",
                lines=[
                    ScriptLine(
                        line_id="l2",
                        character_id="c2",
                        text="晚上十点下暴雨，哪来的麻雀叫声？",
                        takes=[LineTake(take_id="t2", plugin_id="minimax-tts", media_asset_id="asset-d2", duration_ms=2600)],
                        active_take_id="t2",
                    )
                ],
            ),
        ],
    )
    # Deliberately omit linked_line_id to test reverse-lookup via media_asset_id!
    tl = TimelineJSON(
        episode_id="ep-audit",
        loudness_preset=LoudnessPreset.BROADCAST_EBU,
        tracks=[
            TimelineTrack(
                track_id="tr-dlg",
                name="主对白",
                track_type=TrackType.DIALOGUE_MAIN,
                clips=[
                    AudioClip(clip_id="cl1", media_asset_id="asset-d1", linked_line_id=None, start_ms=0, duration_ms=2200),
                    AudioClip(clip_id="cl2", media_asset_id="asset-d2", linked_line_id=None, start_ms=2500, duration_ms=2600),
                ],
            )
        ],
    )
    return ir, tl


def test_asr_chinese_tn_normalizer_and_typo_detection() -> None:
    # Arabic date/number matches Chinese reading -> PASS (0% CER)
    r_ok = _compute_qa_report("今天是2026年12月29日，气温3.5度。", "今天是二零二六年十二月二十九日气温三点五度", "siliconflow-asr-qa")
    assert r_ok.status == "pass", r_ok
    assert r_ok.cer == 0.0

    # Real homophone typo ("泉城" vs "全程") MUST still be caught!
    r_err = _compute_qa_report("早间泉城资讯", "早间全程资讯", "siliconflow-asr-qa")
    assert r_err.status != "pass"
    assert r_err.cer > 0.0
    assert any(d.expected == "泉" or "泉" in d.expected for d in r_err.diffs)


def test_delivery_package_cjk_pdf_cover_loudness_and_reverse_srt() -> None:
    ir, tl = _sample_script_and_timeline()
    master_wav = _sine_wav_bytes(duration_s=5.1, freq=260.0, amp=0.14)

    srt, lrc = generate_srt_and_lrc(tl, ir)
    assert "林夏：陈队，茶水彻底凉透了。" in srt
    assert "陈默：晚上十点下暴雨，哪来的麻雀叫声？" in srt
    assert "（实录/对白）" not in srt
    assert "林夏：" in lrc

    _, chapters = extract_chapters_ffmetadata(tl, ir, "第1集", "听不见的十点钟")
    assert len(chapters) == 2
    assert chapters[0]["title"] == "第一幕：雨夜钟表铺"

    zip_bytes, manifest = build_delivery_package_zip(
        master_wav=master_wav,
        timeline=tl,
        script_ir=ir,
        project_title="听不见的十点钟",
        episode_title="第1集",
        review_stage="draft",
        cover_bytes=None,
        cover_preset="crimson-drama",
        annotations=[
            ReviewAnnotation(
                annotation_id="a1",
                episode_id="ep-audit",
                reviewer_id="u1",
                reviewer_name="张审片",
                stage="review_1",
                timestamp_ms=1200,
                comment="此处雨声偏大，建议压低 3dB。",
            )
        ],
    )
    assert manifest["compliance_status"] == "draft_preview"
    assert manifest["podcast_distribution"]["cover_embedded"] is True
    assert manifest["podcast_distribution"]["cover_source"] == "preset_generated"
    assert manifest["podcast_distribution"]["chapters_count"] == 2
    assert abs(manifest["podcast_distribution"]["lufs"] - (-16.0)) <= 1.0, manifest["podcast_distribution"]
    assert manifest["podcast_distribution"]["true_peak_dbtp"] <= -1.4

    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        pdf_bytes = zf.read("05_qa_signoff_report.pdf")
        assert pdf_bytes.startswith(b"%PDF-")
        # Real embedded CJK font PDF must render readable Chinese via pdftotext and contain no "??"
        assert len(pdf_bytes) > 8000
        with tempfile.NamedTemporaryFile(suffix=".pdf") as pdf_tmp:
            pdf_tmp.write(pdf_bytes)
            pdf_tmp.flush()
            extracted = subprocess.run(
                ["/usr/bin/pdftotext", pdf_tmp.name, "-"],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
        assert "听不见的十点钟" in extracted, extracted
        assert "广电三审三校签字质检报告" in extracted, extracted
        assert "张审片" in extracted, extracted
        assert "第一幕：雨夜钟表铺" in extracted, extracted
        assert "??" not in extracted, extracted
        m4a_bytes = zf.read("02_podcast_distribution_16lufs.m4a")
        with tempfile.NamedTemporaryFile(suffix=".m4a") as tmp:
            tmp.write(m4a_bytes)
            tmp.flush()
            probe = subprocess.run(
                ["ffprobe", "-v", "error", "-show_streams", "-show_chapters", "-of", "json", tmp.name],
                capture_output=True,
                text=True,
                check=True,
            )
            info = json.loads(probe.stdout)
            has_pic = any(s.get("disposition", {}).get("attached_pic") == 1 for s in info.get("streams", []))
            assert has_pic is True
            assert len(info.get("chapters", [])) == 2

    # Final stage flips compliance status to final_compliant when master loudness is compliant
    from vox_media_worker import read_wav_float32, measure_loudness_and_true_peak

    arr, sr = read_wav_float32(master_wav)
    cur_lufs, _ = measure_loudness_and_true_peak(arr, sr)
    scaled = arr * float(10.0 ** ((-23.0 - cur_lufs) / 20.0))
    bc_wav = write_wav_pcm24(scaled, sr)
    _, manifest_final = build_delivery_package_zip(
        master_wav=bc_wav,
        timeline=tl,
        script_ir=ir,
        project_title="听不见的十点钟",
        episode_title="第1集",
        review_stage="final",
        cover_bytes=None,
        annotations=[],
    )
    assert manifest_final["compliance_status"] == "final_compliant"


def test_content_tags_extraction_and_zero_mock_seeding(tmp_path: Path) -> None:
    tags = build_asset_content_tags(
        name="深夜暴雨大提琴悬疑配乐",
        kind=AssetKind.BGM,
        text="雨夜钟表铺里大提琴低沉缓缓切入",
        duration_ms=42000,
        source_engine="jimeng-seed-music",
    )
    assert "雨夜" in tags.scenes or "雨声" in tags.keywords
    assert "悬疑" in tags.moods or "悬疑" in tags.keywords
    assert "大提琴" in tags.instruments_or_elements or "大提琴" in tags.keywords
    assert tags.reusable is True
    assert tags.source_engine == "jimeng-seed-music"
    human = build_human_asset_name(AssetKind.DIALOGUE_TAKE, character_name="林夏", text="陈队，茶水凉透了。")
    assert human.startswith("林夏：")

    db_path = tmp_path / "nomock.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_path}",
        storage_backend="memory",
        redis_url="",
        enable_builtin_mocks=False,
    )
    app = create_app(settings=settings)
    with TestClient(app) as client:
        plugins = client.get("/api/v1/plugins").json()
        assert not any(p["provider_type"] == "mock" for p in plugins)
        # Upload real asset with tags & verify cross-project tag filter
        wav = _sine_wav_bytes(duration_s=1.2)
        up = client.post(
            "/api/v1/media/ingest/upload",
            files={"file": ("rain_thunder.wav", wav, "audio/wav")},
            data={
                "name": "暴雨雷鸣窗边环境声",
                "kind": "sfx",
                "summary": "适合悬疑雨夜开场",
                "tags": "暴雨,雷鸣,悬疑",
                "moods": "紧张,阴冷",
                "scenes": "雨夜,老街",
                "reusable": "true",
            },
        )
        assert up.status_code == 201, up.text
        body = up.json()
        assert body["content_tags"]["summary"] == "适合悬疑雨夜开场"
        assert "暴雨" in body["content_tags"]["keywords"]
        assert body["content_tags"]["reusable"] is True

        filtered = client.get("/api/v1/media", params={"tag": "雷鸣", "reusable_only": "true"}).json()
        assert len(filtered) == 1
        assert filtered[0]["media_asset_id"] == body["media_asset_id"]

        summary = client.get("/api/v1/media/tags/summary").json()
        assert summary["reusable_assets"] >= 1
        assert any(item["tag"] == "雷鸣" for item in summary["tags"])


@pytest.mark.asyncio
async def test_qa_agent_hard_fails_empty_dialogue_and_tts_routing(tmp_path: Path) -> None:
    from app.agents.qa_agent import run_broadcast_qa_agent
    from app.models.tables import EpisodeRow, MediaAssetRow, PluginConfigRow, ProjectRow
    from app.plugins.registry import PluginRegistryService
    from vox_contracts import PluginCapability, PluginProviderType
    from vox_media_worker import ingest_audio_asset

    db_path = tmp_path / "qa_route.db"
    settings = Settings(
        database_url=f"sqlite+aiosqlite:///{db_path}",
        storage_backend="memory",
        redis_url="",
        enable_builtin_mocks=False,
    )
    app = create_app(settings=settings)
    with TestClient(app):
        # 1) Create a BGM-only timeline with 0 dialogue clips and verify QA hard-fails
        async with app.state.session_factory() as session:
            proj = ProjectRow(project_id="p-qa", title="QA测试", mode="radio_program")
            session.add(proj)
            bgm_asset = await ingest_audio_asset(
                _sine_wav_bytes(duration_s=4.0, freq=180.0, amp=0.1),
                app.state.storage,
                asset_id="asset-bgm-only",
                name="测试配乐",
                kind=AssetKind.BGM,
                project_id="p-qa",
            )
            session.add(
                MediaAssetRow(
                    media_asset_id=bgm_asset.media_asset_id,
                    project_id="p-qa",
                    name=bgm_asset.name,
                    kind=AssetKind.BGM.value,
                    master_s3_key=bgm_asset.master_s3_key,
                    preview_s3_key=bgm_asset.preview_s3_key,
                    peaks_s3_key=bgm_asset.peaks_s3_key,
                    duration_ms=bgm_asset.duration_ms,
                    sample_rate=bgm_asset.sample_rate,
                    bit_depth=bgm_asset.bit_depth,
                    channels=bgm_asset.channels,
                )
            )
            tl = TimelineJSON(
                episode_id="ep-qa-empty",
                loudness_preset=LoudnessPreset.BROADCAST_EBU,
                tracks=[
                    TimelineTrack(
                        track_id="tr-bgm",
                        name="BGM",
                        track_type=TrackType.BGM,
                        clips=[AudioClip(clip_id="c-bgm", media_asset_id="asset-bgm-only", start_ms=0, duration_ms=4000)],
                    )
                ],
            )
            ep = EpisodeRow(
                episode_id="ep-qa-empty",
                project_id="p-qa",
                title="空对白测试集",
                episode_number=1,
                timeline_json=tl.model_dump(mode="json"),
            )
            session.add(ep)

            # 2) Enable already-seeded minimax-tts (weight 240) and jimeng-seed-audio (weight 200) and verify routing
            mm_row = await session.get(PluginConfigRow, "minimax-tts")
            jm_row = await session.get(PluginConfigRow, "jimeng-seed-audio")
            assert mm_row is not None and jm_row is not None
            assert mm_row.routing_weight == 240
            assert jm_row.routing_weight == 200
            mm_row.enabled = True
            jm_row.enabled = True
            session.add(mm_row)
            session.add(jm_row)
            await session.commit()

            registry: PluginRegistryService = app.state.plugin_registry
            row_per_line = await registry.resolve_plugin_row(
                session,
                PluginCapability.TTS,
                payload={"text": "大家好，欢迎收听早间资讯", "voice_id": "male-qn-qingse"},
            )
            assert row_per_line.plugin_id == "minimax-tts"
            row_omni = await registry.resolve_plugin_row(
                session,
                PluginCapability.TTS,
                payload={"text": "整场连演", "params": {"mode": "omni_scene"}},
            )
            assert row_omni.plugin_id == "jimeng-seed-audio"

            qa = await run_broadcast_qa_agent(
                session,
                registry,
                app.state.storage,
                "ep-qa-empty",
                measure_loudness=False,
            )
            assert qa["dialogue_clip_count"] == 0
            assert qa["overall_status"] == "fail"
            assert qa["score"] <= 40
