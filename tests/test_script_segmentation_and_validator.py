"""Golden regression tests for v6.0 script segmentation validator, clean offline parser, LLM extraction & async quick-start."""
from __future__ import annotations

import json
import time
from pathlib import Path
from typing import Any

import httpx
import pytest
import yaml
from sqlalchemy import select

from app.core.config import Settings
from app.harness.atomic_tools import ATOMIC_TOOL_MAP, execute_atomic_tool
from app.harness.script_validator import parse_script_offline_clean, validate_script_structure
from app.harness.workspace_mirror import apply_workspace_to_studio, mirror_episode_to_workspace
from app.main import create_app
from app.models.tables import CharacterBibleRow, EpisodeRow
from app.plugins.limiter import InMemoryConcurrencyLimiter
from app.routers.script import _extract_json_payload
from app.services.storage import InMemoryStorageService

# Golden dirty-format script reproducing the exact real screenshot bug (《最后一格抽屉》)
GOLDEN_DIRTY_RAW = """剧名：《最后一格抽屉》
时长：约3分钟
角色：老周（50多岁，声音沙哑温和，车站失物招领处值班员）、苏念（20多岁，语速偏快，带着轻微喘息）

【00:00-0:25 开场】
【音效：老旧钟摆声】
老周（叹气）：下班啦，今天又没人来领那只铁盒。
苏念（急促喘息）：周叔，等一下！我来找昨天落下的钥匙！

【00:25-1:10 抽屉秘密】
【BGM：低沉弦乐渐入】
老周：你确定是放在三号柜子里的？
苏念：对，我记得清清楚楚，还有一张旧车票。
"""

# Exact legacy broken output mimicking the screenshot
LEGACY_BROKEN_SCENES = [
    {
        "scene_id": "scene-1",
        "title": "场景一",
        "lines": [
            {"line_id": "line-1", "speaker": "剧名", "text": "《最后一格抽屉》"},
            {"line_id": "line-2", "speaker": "时长", "text": "约3分钟"},
            {
                "line_id": "line-3",
                "speaker": "角色",
                "text": "老周（50多岁，声音沙哑温和，车站失物招领处值班员）、苏念（20多岁，语速偏快，带着轻微喘息）",
            },
            {"line_id": "line-4", "speaker": "【0", "text": "00-0:25 开场】"},
            {"line_id": "line-5", "speaker": "【音效", "text": "老旧钟摆声】"},
            {"line_id": "line-6", "speaker": "老周", "text": "下班啦，今天又没人来领那只铁盒。"},
            {"line_id": "line-7", "speaker": "苏念", "text": "周叔，等一下！我来找昨天落下的钥匙！"},
        ],
    }
]


def _make_settings(tmp_path: Path, name: str) -> Settings:
    return Settings(
        app_env="test",
        database_url=f"sqlite+aiosqlite:///{tmp_path / name}",
        storage_backend="memory",
        limiter_backend="memory",
        enable_builtin_mocks=False,
        auth_mode="single_user",
        sandbox_enabled=True,
        sandbox_backend="local",
        sandbox_root_dir=str(tmp_path / "sandboxes"),
    )


def test_parse_script_offline_clean_golden_case() -> None:
    scenes = parse_script_offline_clean(GOLDEN_DIRTY_RAW)
    assert len(scenes) == 2
    assert "00:00-0:25" in scenes[0]["title"]
    assert "00:25-1:10" in scenes[1]["title"]

    speakers = {ln["speaker"] for sc in scenes for ln in sc["lines"]}
    assert speakers == {"老周", "苏念"}
    for forbidden in ("剧名", "时长", "角色", "【0", "【音效", "【1"):
        assert forbidden not in speakers

    # Verify SFX/BGM extracted into metadata instead of spoken text
    assert any("老旧钟摆声" in h for h in scenes[0]["lines"][0]["sfx_hints"])
    assert scenes[1]["lines"][0]["bgm_mood"] == "低沉弦乐渐入"

    # Clean output MUST pass validator
    report = validate_script_structure(
        GOLDEN_DIRTY_RAW,
        scenes,
        [{"name": "老周"}, {"name": "苏念"}],
    )
    assert report["passed"] is True, report["errors"]
    assert report["errors"] == []


def test_validate_script_structure_catches_legacy_dirty_data() -> None:
    report = validate_script_structure(
        GOLDEN_DIRTY_RAW,
        LEGACY_BROKEN_SCENES,
        [
            {"name": "剧名"},
            {"name": "时长"},
            {"name": "角色"},
            {"name": "【0"},
            {"name": "【音效"},
            {"name": "老周"},
            {"name": "苏念"},
            {"name": "【1"},  # orphan role with 0 lines
            {"name": "老周（50多岁，声音沙哑温和，车站失物招领处值班员）"},  # overlong role name > 15 chars
        ],
    )
    assert report["passed"] is False
    joined = "\n".join(report["errors"])
    assert "剧名" in joined
    assert "时长" in joined
    assert "角色" in joined
    assert "【0" in joined
    assert "【音效" in joined
    assert "压进了 1 个场次" in joined
    assert "孤立角色" in joined
    assert "过长" in joined

    # SFX/timestamp directly in spoken text MUST also be rejected
    bad_text_report = validate_script_structure(
        "老周：你好",
        [
            {
                "scene_id": "s1",
                "title": "开场",
                "lines": [
                    {"line_id": "l1", "speaker": "老周", "text": "【音效：钟摆声】"},
                    {"line_id": "l2", "speaker": "苏念", "text": "[BGM: 悬疑]"},
                ],
            }
        ],
    )
    assert bad_text_report["passed"] is False
    assert len(bad_text_report["errors"]) >= 2


def test_extract_json_payload_tolerates_think_and_fences() -> None:
    raw = '<think>仔细分析场次和角色中...\n{"not": "this"}</think>\n说明文字前置\n```json\n{"scenes": [{"scene_id": "scene-1", "title": "开场", "lines": [{"line_id": "l1", "speaker": "老周", "text": "下班啦。"}]}]}\n```\n说明文字后置'
    parsed = _extract_json_payload(raw)
    assert parsed is not None
    assert len(parsed["scenes"]) == 1
    assert parsed["scenes"][0]["lines"][0]["speaker"] == "老周"

    # Also test plain text wrapping without code fences
    raw2 = "<think>ok</think>好的，结果如下：{\"scenes\": []} 请查收。"
    parsed2 = _extract_json_payload(raw2)
    assert parsed2 == {"scenes": []}
    assert _extract_json_payload("<think>只有思考</think>") is None


@pytest.mark.asyncio
async def test_segment_script_retries_once_and_rejects_dirty_without_fallback(tmp_path: Path) -> None:
    app = create_app(
        settings=_make_settings(tmp_path, "seg_retry.db"),
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )
    async with app.router.lifespan_context(app):
        # Register a programmable fake LLM returning dirty data first, then clean data on retry
        call_counter = {"n": 0, "mode": "fix_on_retry"}

        class _FakeLLM:
            plugin_id = "fake-llm"
            capability = "llm"

            def __init__(self, *args: Any, **kwargs: Any) -> None:
                pass

            async def complete(self, req: Any) -> Any:
                call_counter["n"] += 1
                if call_counter["mode"] == "always_dirty" or call_counter["n"] == 1:
                    payload = {"scenes": LEGACY_BROKEN_SCENES}
                else:
                    payload = {"scenes": parse_script_offline_clean(GOLDEN_DIRTY_RAW)}
                content = f"<think>draft {call_counter['n']}</think>\n```json\n{json.dumps(payload, ensure_ascii=False)}\n```"
                from vox_contracts import LLMResponse
                return LLMResponse(content=content, parsed_json=None, model="fake-v1", usage={})

        async with app.state.session_factory() as session:
            from app.models.tables import PluginConfigRow
            from datetime import UTC, datetime
            session.add(
                PluginConfigRow(
                    plugin_id="fake-llm",
                    name="Fake LLM",
                    capability="llm",
                    plugin_type="mock",
                    enabled=True,
                    weight=100,
                    max_concurrency=5,
                    timeout_s=30,
                    extra_config_json={},
                    created_at=datetime.now(UTC),
                    updated_at=datetime.now(UTC),
                )
            )
            await session.commit()

        orig_invoke = app.state.plugin_registry.invoke

        async def _patched_invoke(session: Any, capability: Any, payload: dict[str, Any], **kwargs: Any) -> Any:
            if kwargs.get("plugin_id") == "fake-llm" or str(capability) in {"llm", "PluginCapability.LLM"}:
                call_counter["n"] += 1
                if call_counter["mode"] == "always_dirty" or call_counter["n"] == 1:
                    data = {"scenes": LEGACY_BROKEN_SCENES}
                else:
                    data = {"scenes": parse_script_offline_clean(GOLDEN_DIRTY_RAW)}
                content = f"<think>draft {call_counter['n']}</think>\n```json\n{json.dumps(data, ensure_ascii=False)}\n```"
                return "fake-llm", {"content": content, "parsed_json": None}
            return await orig_invoke(session, capability, payload, **kwargs)

        app.state.plugin_registry.invoke = _patched_invoke

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            proj = (await client.post("/api/v1/projects", json={"title": "拆本测试", "mode": "radio_drama"})).json()
            ep_id = proj["episodes"][0]["episode_id"]

            # 1) Dirty on attempt 1 -> auto-retry -> clean on attempt 2 -> HTTP 200!
            res_ok = await client.post(
                f"/api/v1/episodes/{ep_id}/script/segment",
                json={"raw_text": GOLDEN_DIRTY_RAW, "llm_plugin_id": "fake-llm"},
            )
            assert res_ok.status_code == 200, res_ok.text
            assert call_counter["n"] == 2
            ir = res_ok.json()["script_ir"]
            assert len(ir["scenes"]) == 2
            assert {c["name"] for c in ir["characters"]} == {"老周", "苏念"}

            # 2) Always dirty + allow_offline_fallback=False -> HTTP 422, DB NOT polluted!
            proj2 = (await client.post("/api/v1/projects", json={"title": "脏数据拦截测试", "mode": "radio_drama"})).json()
            ep2_id = proj2["episodes"][0]["episode_id"]
            call_counter["n"] = 0
            call_counter["mode"] = "always_dirty"
            res_422 = await client.post(
                f"/api/v1/episodes/{ep2_id}/script/segment",
                json={"raw_text": GOLDEN_DIRTY_RAW, "llm_plugin_id": "fake-llm", "allow_offline_fallback": False},
            )
            assert res_422.status_code == 422, res_422.text
            assert call_counter["n"] == 2
            ep2_script = (await client.get(f"/api/v1/episodes/{ep2_id}/script")).json()
            assert ep2_script["scenes"] == []

            # 3) Always dirty + allow_offline_fallback=True -> clean offline rule parser!
            call_counter["n"] = 0
            res_fb = await client.post(
                f"/api/v1/episodes/{ep2_id}/script/segment",
                json={"raw_text": GOLDEN_DIRTY_RAW, "llm_plugin_id": "fake-llm", "allow_offline_fallback": True},
            )
            assert res_fb.status_code == 200, res_fb.text
            ir_fb = res_fb.json()["script_ir"]
            assert len(ir_fb["scenes"]) == 2
            assert {c["name"] for c in ir_fb["characters"]} == {"老周", "苏念"}


@pytest.mark.asyncio
async def test_quick_start_async_handoff_and_apply_gate(tmp_path: Path) -> None:
    assert "validate_script_structure" in ATOMIC_TOOL_MAP
    app = create_app(
        settings=_make_settings(tmp_path, "qs_async.db"),
        storage=InMemoryStorageService(),
        limiter=InMemoryConcurrencyLimiter(),
    )
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            t0 = time.monotonic()
            qs = await client.post(
                "/api/v1/agent/quick-start",
                json={"prompt": GOLDEN_DIRTY_RAW, "mode": "radio_drama"},
            )
            elapsed = time.monotonic() - t0
            assert qs.status_code == 201, qs.text
            assert elapsed < 1.0, f"quick-start took too long: {elapsed:.2f}s"

            data = qs.json()
            assert data["auto_start"] is True
            assert data["session_id"]
            assert data["title"] == "最后一格抽屉"
            assert "raw_input.txt" in data["auto_start_prompt"]
            assert "validate_script_structure" in data["auto_start_prompt"]
            assert "autostart=1" in data["script_url"]

            ep_id = data["episode_id"]
            ep_dir = app.state.sandbox_manager.episode_workspace_dir("usr-admin-seed", ep_id)
            raw_path = ep_dir / "raw_input.txt"
            assert raw_path.exists()
            assert "最后一格抽屉" in raw_path.read_text(encoding="utf-8")

            # Verify apply_to_studio rejects dirty script.md/cast.yaml via mandatory validator gate
            dirty_md = "\n".join(
                [
                    "## [scene:scene-1] 场景一",
                    "- [line-1] **剧名** (neutral): 《最后一格抽屉》",
                    "- [line-2] **【音效** (neutral): 老旧钟摆声】",
                ]
            )
            async with app.state.session_factory() as session:
                await mirror_episode_to_workspace(session, app.state, "usr-admin-seed", ep_id)
                (ep_dir / "script.md").write_text(dirty_md, encoding="utf-8")
                (ep_dir / "cast.yaml").write_text(
                    yaml.safe_dump([{"name": "剧名"}, {"name": "【音效"}], allow_unicode=True),
                    encoding="utf-8",
                )
                val_res = await execute_atomic_tool(
                    "validate_script_structure",
                    {"episode_id": ep_id},
                    session=session,
                    app_state=app.state,
                    user=None,
                    session_id=data["session_id"],
                    episode_id=ep_id,
                )
                assert val_res["passed"] is False and len(val_res["errors"]) >= 2

                blocked = await apply_workspace_to_studio(
                    session,
                    app.state,
                    user=None,
                    episode_id=ep_id,
                    workspace_ep_dir=ep_dir,
                    summary="尝试提交脏剧本",
                    changed_files=["script.md", "cast.yaml"],
                )
                assert blocked["ok"] is False
                assert blocked["status_code"] == 422
                assert len(blocked["errors"]) >= 2

                # Now write clean script.md + cast.yaml -> passes gate and creates CharacterBibleRows!
                clean_md = "\n".join(
                    [
                        "## [scene:scene-1] 00:00-0:25 开场",
                        "- [s1-line-1] **老周** (sad): 下班啦，今天又没人来领那只铁盒。",
                        "  <!-- sfx: 老旧钟摆声 -->",
                        "- [s1-line-2] **苏念** (tense): 周叔，等一下！我来找昨天落下的钥匙！",
                        "",
                        "## [scene:scene-2] 00:25-1:10 抽屉秘密",
                        "- [s2-line-1] **老周** (neutral): 你确定是放在三号柜子里的？",
                        "  <!-- bgm: 低沉弦乐渐入 -->",
                    ]
                )
                (ep_dir / "script.md").write_text(clean_md, encoding="utf-8")
                (ep_dir / "cast.yaml").write_text(yaml.safe_dump([{"name": "老周"}, {"name": "苏念"}], allow_unicode=True), encoding="utf-8")
                ok_res = await apply_workspace_to_studio(
                    session,
                    app.state,
                    user=None,
                    episode_id=ep_id,
                    workspace_ep_dir=ep_dir,
                    summary="提交干净剧本",
                    changed_files=["script.md", "cast.yaml"],
                )
                assert ok_res["ok"] is True, ok_res
                ep_after = await session.get(EpisodeRow, ep_id)
                assert len(ep_after.script_ir_json["scenes"]) == 2
                char_rows = list(
                    (
                        await session.execute(
                            select(CharacterBibleRow).where(CharacterBibleRow.project_id == data["project_id"])
                        )
                    ).scalars().all()
                )
                assert {c.name for c in char_rows} == {"老周", "苏念"}
