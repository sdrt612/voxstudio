from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import unquote

import httpx

from vox_contracts import AssetKind, LoudnessPreset, TimelineJSON
from vox_media_worker import ingest_audio_asset
from vox_plugin_sdk.mocks.audio_gen import generate_pcm24_wav_bytes


async def test_media_download_wav_and_opus_and_episode_renders(tmp_path: Path) -> None:
    from app.core.config import Settings
    from app.main import create_app
    from app.models.tables import RenderJobRow
    from app.plugins.limiter import InMemoryConcurrencyLimiter
    from app.plugins.pipeline import persist_media_asset_row
    from app.services.storage import InMemoryStorageService

    settings = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / 'dl_test.db'}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=True,
    )
    app = create_app(
        settings=settings,
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )
    sample_wav = generate_pcm24_wav_bytes(duration_ms=400, freq_hz=440.0, amplitude=0.25)

    async with app.router.lifespan_context(app):
        storage = app.state.storage
        asset = await ingest_audio_asset(
            sample_wav,
            storage,
            asset_id="asset-test-dl-01",
            name="广播剧成片_第一集",
            kind=AssetKind.EXPORT_MASTER,
            project_id="proj-dl-test",
            input_ext=".wav",
        )
        async with app.state.session_factory() as session:
            await persist_media_asset_row(session, asset)
            now = datetime.now(UTC)
            session.add(
                RenderJobRow(
                    render_id="rnd-test-dl-01",
                    episode_id="ep-dl-test",
                    project_id="proj-dl-test",
                    loudness_preset=LoudnessPreset.BROADCAST_EBU.value,
                    status="succeeded",
                    output_media_asset_id=asset.media_asset_id,
                    report_json={
                        "duration_ms": asset.duration_ms,
                        "sample_rate": 48000,
                        "bit_depth": 24,
                        "channels": 2,
                        "integrated_lufs": -23.0,
                        "true_peak_dbtp": -3.2,
                        "loudness_preset": "broadcast_ebu",
                        "tracks_rendered": 2,
                        "clips_rendered": 3,
                    },
                    created_at=now,
                    updated_at=now,
                )
            )
            await session.commit()

        expected_wav = await storage.download_bytes(asset.master_s3_key)
        expected_opus = await storage.download_bytes(asset.preview_s3_key)

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # 1) WAV download
            wav_resp = await client.get("/api/v1/media/asset-test-dl-01/download?format=wav")
            assert wav_resp.status_code == 200, wav_resp.text
            assert wav_resp.headers["content-type"].startswith("audio/wav")
            disp = wav_resp.headers["content-disposition"]
            assert "attachment;" in disp
            assert "广播剧成片_第一集.wav" in unquote(disp)
            assert wav_resp.content == expected_wav

            # 2) Opus download
            opus_resp = await client.get("/api/v1/media/asset-test-dl-01/download?format=opus")
            assert opus_resp.status_code == 200, opus_resp.text
            assert opus_resp.headers["content-type"].startswith("audio/ogg")
            assert "attachment;" in opus_resp.headers["content-disposition"]
            assert opus_resp.content == expected_opus

            # 3) /urls includes download paths
            urls_resp = await client.get("/api/v1/media/asset-test-dl-01/urls")
            assert urls_resp.status_code == 200
            urls_body = urls_resp.json()
            assert urls_body["wav_download_path"] == "/api/v1/media/asset-test-dl-01/download?format=wav"
            assert urls_body["opus_download_path"] == "/api/v1/media/asset-test-dl-01/download?format=opus"

            # 4) Episode render history endpoint
            hist_resp = await client.get("/api/v1/render/episodes/ep-dl-test/renders")
            assert hist_resp.status_code == 200, hist_resp.text
            hist = hist_resp.json()
            assert len(hist) == 1
            rec = hist[0]
            assert rec["render_id"] == "rnd-test-dl-01"
            assert rec["status"] == "succeeded"
            assert rec["media_asset"]["media_asset_id"] == "asset-test-dl-01"
            assert rec["wav_download_path"] == "/api/v1/media/asset-test-dl-01/download?format=wav"
            assert rec["opus_download_path"] == "/api/v1/media/asset-test-dl-01/download?format=opus"
            assert rec["preview_stream_path"] == "/api/v1/media/asset-test-dl-01/stream/preview"

            # Sanity check import
            _ = TimelineJSON(episode_id="ep-dl-test")
