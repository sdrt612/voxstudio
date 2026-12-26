from __future__ import annotations

from typing import Any

from vox_contracts import (
    AssetKind,
    CopyrightMetadata,
    MediaSearchHit,
    MediaSearchRequest,
    MediaSearchResponse,
)

from ..base import MediaSearchPlugin

_BUILTIN_CATALOG: list[dict[str, Any]] = [
    {
        "asset_id": "mock-bgm-suspense-01",
        "title": "迷雾弦乐暗流",
        "kind": AssetKind.BGM,
        "duration_ms": 60000,
        "mood_tags": ["suspense", "dark", "night", "悬疑", "紧张", "深夜"],
    },
    {
        "asset_id": "mock-bgm-warm-01",
        "title": "晨光木吉他",
        "kind": AssetKind.BGM,
        "duration_ms": 48000,
        "mood_tags": ["warm", "calm", "healing", "温暖", "平静", "治愈"],
    },
    {
        "asset_id": "mock-sfx-rain-01",
        "title": "檐下细雨声",
        "kind": AssetKind.SFX,
        "duration_ms": 18000,
        "mood_tags": ["rain", "night", "weather", "雨声", "下雨", "夜晚"],
    },
    {
        "asset_id": "mock-sfx-wave-01",
        "title": "灯塔海浪拍岸",
        "kind": AssetKind.SFX,
        "duration_ms": 22000,
        "mood_tags": ["ocean", "wave", "sea", "海浪", "大海", "风声"],
    },
    {
        "asset_id": "mock-roomtone-studio-01",
        "title": "安静室内环境底噪",
        "kind": AssetKind.ROOM_TONE,
        "duration_ms": 30000,
        "mood_tags": ["room", "tone", "indoor", "quiet", "底噪", "室内", "安静"],
    },
]


class MockMediaSearchPlugin(MediaSearchPlugin):
    """Offline mock media search over a curated royalty-free catalog."""

    def __init__(
        self,
        plugin_id: str = "mock-media-search",
        config: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(plugin_id, config)

    async def search(self, request: MediaSearchRequest) -> MediaSearchResponse:
        q = request.query.strip().lower()
        mood = (request.mood or "").strip().lower()
        allowed_kinds = set(request.kinds)

        matches: list[MediaSearchHit] = []
        for item in _BUILTIN_CATALOG:
            if allowed_kinds and item["kind"] not in allowed_kinds:
                continue
            tags = [t.lower() for t in item["mood_tags"]]
            haystack = f"{item['title'].lower()} {' '.join(tags)}"
            score = 0.4
            if q and (q in haystack or any(q in t for t in tags)):
                score = 0.95
            elif mood and (mood in haystack or any(mood in t for t in tags)):
                score = 0.85
            elif q and not any(tok in haystack for tok in q.split()):
                continue

            matches.append(
                MediaSearchHit(
                    asset_id=item["asset_id"],
                    title=item["title"],
                    kind=item["kind"],
                    preview_url=f"mock://preview/{item['asset_id']}.opus",
                    download_url=f"mock://master/{item['asset_id']}.wav",
                    duration_ms=item["duration_ms"],
                    score=score,
                    mood_tags=list(item["mood_tags"]),
                    copyright=CopyrightMetadata(
                        source="voxstudio_builtin_mock",
                        license_type="cc0",
                        attribution="",
                        commercial_allowed=True,
                        tags=[item["kind"].value, *item["mood_tags"][:2]],
                    ),
                )
            )

        matches.sort(key=lambda h: h.score, reverse=True)
        limited = matches[: request.limit]
        return MediaSearchResponse(hits=limited, total=len(matches))
