from __future__ import annotations

import difflib
from datetime import UTC, datetime
from typing import Any

from vox_contracts import ASRQARequest, ASRQAResponse, QAReport, WordDiffItem

from ..base import ASRQAPlugin


class MockASRQAPlugin(ASRQAPlugin):
    """Offline mock ASR reverse-check with real difflib char-level diff."""

    def __init__(
        self,
        plugin_id: str = "mock-asr-qa",
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)

    async def inspect(self, request: ASRQARequest) -> ASRQAResponse:
        expected = request.expected_text
        simulate_error = bool(request.params.get("simulate_error")) or ("错字测试" in expected)
        if "override_transcript" in request.params:
            transcript = str(request.params["override_transcript"])
        elif simulate_error:
            if "错字测试" in expected:
                transcript = expected.replace("错字测试", "错自测视", 1)
            elif len(expected) >= 2:
                transcript = expected[:-1] + "啊"
            else:
                transcript = expected + "漏"
        else:
            transcript = expected

        matcher = difflib.SequenceMatcher(a=expected, b=transcript)
        diffs: list[WordDiffItem] = []
        error_chars = 0
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            if tag == "equal":
                continue
            error_chars += max(i2 - i1, j2 - j1)
            diffs.append(
                WordDiffItem(
                    op=tag,
                    expected=expected[i1:i2],
                    actual=transcript[j1:j2],
                    start_index=i1,
                    end_index=i2,
                )
            )

        cer = (error_chars / len(expected)) if expected else 0.0
        status = "pass" if cer == 0.0 else ("warning" if cer <= 0.15 else "fail")

        report = QAReport(
            status=status,
            transcript=transcript,
            cer=round(cer, 4),
            diffs=diffs,
            checked_at=datetime.now(UTC),
            plugin_id=self.plugin_id,
        )
        return ASRQAResponse(
            qa_report=report,
            metadata={"provider": "mock", "plugin_id": self.plugin_id},
        )
