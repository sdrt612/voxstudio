"""Phase C tests: inspect_audio FFmpeg auto-heal, ASR 3-retry circuit breaker, approval gate & SSE logs."""
from __future__ import annotations

import io
import math
import struct
import wave
from pathlib import Path
from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.core.config import Settings
from app.harness.atomic_tools import (
    attempt_auto_heal_audio,
    compute_cer,
    execute_atomic_tool,
    inspect_audio_file,
)
from app.main import create_app
from app.models.tables import AgentApprovalRow, AudioQAReportRow
from vox_contracts import ASRQAResponse, QAReport, WordDiffItem


def _make_noisy_silent_wav(path: Path, lead_silence_s: float = 1.4, tone_s: float = 2.0, amp: float = 0.99) -> None:
    sr = 48000
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        # Leading dead silence (>0.8s)
        frames.extend(b"\x00\x00" * int(sr * lead_silence_s))
        # Loud clipping-near tone
        for i in range(int(sr * tone_s)):
            val = int(max(-1.0, min(1.0, amp * math.sin(2.0 * math.pi * 440.0 * i / sr))) * 32767.0)
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))
    path.write_bytes(buf.getvalue())


def _make_clean_wav(path: Path, dur_s: float = 1.5, amp: float = 0.1) -> None:
    sr = 48000
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(int(sr * dur_s)):
            val = int(amp * math.sin(2.0 * math.pi * 440.0 * i / sr) * 32767.0)
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))
    path.write_bytes(buf.getvalue())


def test_compute_cer_ignores_punctuation() -> None:
    assert compute_cer("你好，世界！", "你好世界") == 0.0
    assert compute_cer("今天天气真不错", "今天天气真错") > 0.08


@pytest.mark.asyncio
async def test_inspect_audio_auto_heals_silence_and_loudness(tmp_path: Path) -> None:
    db_file = tmp_path / "qa_heal.db"
    cfg = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{db_file}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=False,
        sandbox_enabled=True,
        sandbox_backend="local",
        sandbox_root_dir=str(tmp_path / "sandboxes"),
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        bad_wav = tmp_path / "bad_clip.wav"
        _make_noisy_silent_wav(bad_wav, lead_silence_s=1.4, tone_s=2.0, amp=0.99)

        async with app.state.session_factory() as session:
            initial = await inspect_audio_file(session, app.state, file_path=bad_wav, target_lufs=-23.0)
            assert initial["passed"] is False
            codes = {i["code"] for i in initial["issues"]}
            assert "leading_silence" in codes
            assert "loudness_out_of_range" in codes or "true_peak_clipping" in codes

            healed = await attempt_auto_heal_audio(
                session,
                app.state,
                file_path=bad_wav,
                target_lufs=-23.0,
            )
            assert healed["ok"] is True, healed
            assert healed["local_fix_attempts"] <= 2
            assert healed["report"]["passed"] is True
            assert abs(healed["report"]["lufs"] - (-23.0)) <= 2.0
            assert healed["report"]["true_peak_dbtp"] <= -1.5

            reports = (await session.execute(select(AudioQAReportRow))).scalars().all()
            assert len(reports) >= 2


@pytest.mark.asyncio
async def test_asr_cer_circuit_breaker_stops_after_three_retries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    db_file = tmp_path / "qa_breaker.db"
    cfg = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{db_file}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=False,
        sandbox_enabled=True,
        sandbox_backend="local",
        sandbox_root_dir=str(tmp_path / "sandboxes"),
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        clean_wav = tmp_path / "line.wav"
        _make_clean_wav(clean_wav, dur_s=1.5, amp=0.1)
        ep_dir = tmp_path / "ep_ws"
        ep_dir.mkdir()
        (ep_dir / "plan.md").write_text("# 制作清单\n", encoding="utf-8")

        async def _fake_invoke(*args: Any, **kwargs: Any) -> tuple[str, dict[str, Any]]:
            return (
                "siliconflow-asr-qa",
                {
                    "qa_report": {
                        "expected_text": "林夏推开钟表铺木门",
                        "transcript": "完全不匹配的识别文本",
                        "cer": 0.85,
                        "passed": False,
                        "diffs": [],
                    }
                },
            )

        monkeypatch.setattr(app.state.plugin_registry, "invoke", _fake_invoke)
        regen_calls = 0

        async def _fake_regen(attempt: int, issues: list[dict[str, Any]]) -> Path:
            nonlocal regen_calls
            regen_calls += 1
            return clean_wav

        async with app.state.session_factory() as session:
            result = await attempt_auto_heal_audio(
                session,
                app.state,
                file_path=clean_wav,
                ep_dir=ep_dir,
                node_id="node-ln-1",
                expected_text="林夏推开钟表铺木门",
                target_lufs=-23.0,
                regen_fn=_fake_regen,
            )
            assert result["ok"] is False
            assert result["needs_human_review"] is True
            assert regen_calls == 3
            assert result["paid_regen_attempts"] == 3
            plan_txt = (ep_dir / "plan.md").read_text(encoding="utf-8")
            assert "需人工听检" in plan_txt
            assert "node-ln-1" in plan_txt


@pytest.mark.asyncio
async def test_batch_vox_ai_approval_gate_and_background_run_logs(tmp_path: Path) -> None:
    db_file = tmp_path / "atomic_gate.db"
    cfg = Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{db_file}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=False,
        sandbox_enabled=True,
        sandbox_backend="local",
        sandbox_root_dir=str(tmp_path / "sandboxes"),
    )
    app = create_app(settings=cfg)
    async with app.router.lifespan_context(app):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            proj = (await client.post("/api/v1/projects", json={"title": "原子工具测试", "mode": "radio_drama"})).json()
            ep_id = proj["episodes"][0]["episode_id"]
            sess = (await client.post("/api/v1/agent/sessions", json={"project_id": proj["project_id"], "episode_id": ep_id, "mode": "execute"})).json()
            sid = sess["session_id"]

            # 1) Batch > 10 items MUST trigger approval card without invoking external TTS
            async with app.state.session_factory() as session:
                res = await execute_atomic_tool(
                    "vox_ai",
                    {"action": "tts", "params": {"items": [{"text": f"句{i}"} for i in range(12)]}},
                    session=session,
                    app_state=app.state,
                    user=None,
                    session_id=sid,
                    episode_id=ep_id,
                    approved=False,
                )
                assert res["ok"] is False
                assert res["requires_approval"] is True
                ap = await session.get(AgentApprovalRow, res["approval_id"])
                assert ap is not None and ap.status == "pending"

                # 2) Background run_bash returns run_id immediately & streams logs over SSE
                run_res = await execute_atomic_tool(
                    "run_bash",
                    {"command": "echo 'hello-sandbox-v5'", "background": True},
                    session=session,
                    app_state=app.state,
                    user=None,
                    session_id=sid,
                    episode_id=ep_id,
                )
                assert run_res["ok"] is True
                assert run_res["background"] is True
                run_id = run_res["run_id"]

            # Wait briefly by consuming SSE log stream
            sse_resp = await client.get(f"/api/v1/agent/sessions/{sid}/runs/{run_id}/logs")
            assert sse_resp.status_code == 200
            assert "hello-sandbox-v5" in sse_resp.text

            # 3) Plan endpoint GET/PUT works cleanly
            put_plan = await client.put(f"/api/v1/episodes/{ep_id}/plan", json={"plan_md": "# 新清单\n- [x] 测试\n"})
            assert put_plan.status_code == 200
            get_plan = (await client.get(f"/api/v1/episodes/{ep_id}/plan")).json()
            assert "新清单" in get_plan["plan_md"]

            # 4) Sandbox status endpoint works
            sbx_st = await client.get("/api/v1/sandbox/status")
            assert sbx_st.status_code == 200
            assert sbx_st.json()["max_concurrent"] == 12
