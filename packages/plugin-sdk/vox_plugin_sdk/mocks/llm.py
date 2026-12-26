from __future__ import annotations

import json
from typing import Any

from vox_contracts import LLMRequest, LLMResponse

from ..base import LLMPlugin


class MockLLMPlugin(LLMPlugin):
    """Offline mock LLM for script segmentation, editing tips, and SFX query expansion."""

    def __init__(self, plugin_id: str = "mock-llm", config: dict[str, Any] | None = None) -> None:
        super().__init__(plugin_id, config)

    async def complete(self, request: LLMRequest) -> LLMResponse:
        user_text = next(
            (m.content for m in reversed(request.messages) if m.role == "user"),
            "",
        )
        raw_lines = [line.strip() for line in user_text.splitlines() if line.strip()]
        if not raw_lines:
            raw_lines = ["旁白：欢迎使用 VoxStudio。"]

        lines_out: list[dict[str, Any]] = []
        for idx, raw in enumerate(raw_lines, start=1):
            if "：" in raw:
                speaker, text = raw.split("：", 1)
            elif ":" in raw:
                speaker, text = raw.split(":", 1)
            else:
                speaker, text = "旁白", raw
            lines_out.append(
                {
                    "line_id": f"line-{idx}",
                    "speaker": speaker.strip() or "旁白",
                    "text": text.strip() or raw,
                    "emotion_tag": "tense" if ("！" in raw or "!" in raw) else "neutral",
                    "sfx_hints": ["雨声"] if "雨" in raw else [],
                }
            )

        parsed = {
            "scenes": [
                {
                    "scene_id": "scene-1",
                    "title": "自动拆解场景一",
                    "lines": lines_out,
                }
            ],
            "editing_suggestions": [
                "建议在转折句前预留 350ms 气口并铺设低电平环境底噪。",
            ],
        }
        content = json.dumps(parsed, ensure_ascii=False)
        prompt_tokens = sum(len(m.content) for m in request.messages)
        return LLMResponse(
            content=content,
            parsed_json=parsed,
            model=request.model or "mock-llm-v1",
            usage={
                "prompt_tokens": prompt_tokens,
                "completion_tokens": len(content),
            },
        )
