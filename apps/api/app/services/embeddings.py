"""Pure-CPU bilingual semantic embedding & pgvector search helper (zero GPU dependencies)."""
from __future__ import annotations

import hashlib
import math
import re
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from ..models.tables import MediaAssetRow

EMBEDDING_MODEL = "vox-bilingual-hash-128"
EMBEDDING_DIM = 128

# Bilingual audio-domain semantic concept buckets (slots 0..23)
_CONCEPT_GROUPS: tuple[tuple[str, ...], ...] = (
    ("悬疑", "惊悚", "诡异", "暗流", "谜", "神秘", "suspense", "thriller", "mystery", "eerie", "dark"),
    ("紧张", "压迫", "危机", "追逐", "心跳", "tense", "tension", "chase", "urgent", "intense"),
    ("雨", "暴雨", "雨夜", "雨声", "淋雨", "rain", "rainy", "drizzle", "storm", "downpour"),
    ("雷", "雷声", "闪电", "雷鸣", "轰鸣", "thunder", "lightning", "boom", "rumble"),
    ("风", "狂风", "呼啸", "海风", "微风", "wind", "windy", "breeze", "gale", "howl"),
    ("温暖", "治愈", "柔和", "温馨", "阳光", "warm", "cozy", "gentle", "soft", "tender"),
    ("悲伤", "哀伤", "哭", "离别", "钢琴", "sad", "melancholy", "sorrow", "cry", "piano"),
    ("欢快", "开心", "轻松", "明快", "喜剧", "happy", "bright", "upbeat", "cheerful", "comedy"),
    ("动作", "爆炸", "打斗", "撞击", "拳", "action", "impact", "explosion", "fight", "hit", "crash"),
    ("室内", "房间", "底噪", "环境", "空气", "room", "room_tone", "ambient", "ambience", "indoor", "hum"),
    ("电话", "通话", "对讲机", "电台", "信号", "phone", "call", "radio", "walkie", "intercom"),
    ("脚步", "走路", "跑", "门", "开门", "footstep", "step", "walk", "run", "door", "knock"),
    ("科幻", "太空", "未来", "电子", "飞船", "scifi", "sci-fi", "space", "synth", "electronic", "cyber"),
    ("古风", "江湖", "古筝", "箫", "古代", "ancient", "chinese", "guzheng", "flute", "sword"),
    ("海", "海浪", "灯塔", "汽笛", "港口", "sea", "ocean", "wave", "lighthouse", "horn", "harbor"),
    ("城市", "街道", "车流", "地铁", "汽车", "city", "street", "traffic", "car", "subway", "urban"),
    ("森林", "鸟鸣", "夜晚", "虫鸣", "自然", "forest", "bird", "night", "nature", "cricket"),
    ("配乐", "背景", "bgm", "弦乐", "吉他", "music", "score", "strings", "guitar", "soundtrack"),
    ("音效", "提示", "sfx", "转场", "嗖", "effect", "chime", "whoosh", "transition", "alert"),
    ("低沉", "厚重", "氛围", "铺底", "bass", "drone", "deep", "pad", "bed", "underscore"),
    ("高亢", "清脆", "铃声", "钟声", "bell", "ring", "crisp", "sparkle", "bright"),
    ("安静", "寂静", "夜晚", "午夜", "quiet", "silence", "midnight", "calm", "still"),
    ("恐怖", "鬼", "尖叫", "冷风", "horror", "ghost", "scream", "creepy", "haunted"),
    ("人声", "对白", "旁白", "音色", "voice", "dialogue", "narration", "vocal", "speech"),
)


def _normalize(vec: list[float]) -> list[float]:
    norm = math.sqrt(sum(v * v for v in vec))
    if norm <= 1e-12:
        return vec
    return [round(v / norm, 6) for v in vec]


def build_asset_search_text(row: MediaAssetRow) -> str:
    parts = [row.name, row.kind]
    if row.copyright_json:
        cp = row.copyright_json
        if cp.get("source"):
            parts.append(str(cp["source"]))
        if cp.get("license_type"):
            parts.append(str(cp["license_type"]))
        for tag in cp.get("tags") or []:
            parts.append(str(tag))
    if row.voice_rights_json and row.voice_rights_json.get("licensor"):
        parts.append(str(row.voice_rights_json["licensor"]))
    if row.content_tags_json and isinstance(row.content_tags_json, dict):
        ct = row.content_tags_json
        for k in ("summary", "category", "source_engine"):
            if ct.get(k):
                parts.append(str(ct[k]))
        for k in ("moods", "scenes", "characters", "instruments_or_elements", "usage_hints", "keywords"):
            arr = ct.get(k)
            if isinstance(arr, list):
                parts.extend(str(x) for x in arr if x)
    return " ".join(p for p in parts if p)


def embed_text(text_input: str, dim: int = EMBEDDING_DIM) -> list[float]:
    """Deterministically project bilingual text into an L2-normalized semantic vector."""
    vec = [0.0] * dim
    lowered = (text_input or "").strip().lower()
    if not lowered:
        return vec

    # 1) Concept bucket activations (high semantic weight for bilingual synonyms)
    concept_slots = min(len(_CONCEPT_GROUPS), dim)
    for idx in range(concept_slots):
        terms = _CONCEPT_GROUPS[idx]
        hits = sum(1 for t in terms if t in lowered)
        if hits > 0:
            vec[idx] += 2.2 + 0.4 * min(hits - 1, 3)

    # 2) Hashed token & character bigram projections in remaining dimensions
    rem_start = concept_slots
    rem_span = max(1, dim - rem_start)
    tokens = re.findall(r"[a-z0-9_]+|[\u4e00-\u9fff]+", lowered)
    grams: list[str] = []
    for tok in tokens:
        grams.append(tok)
        if re.fullmatch(r"[\u4e00-\u9fff]+", tok) and len(tok) >= 2:
            for i in range(len(tok) - 1):
                grams.append(tok[i : i + 2])
        elif len(tok) >= 3:
            for i in range(len(tok) - 2):
                grams.append(tok[i : i + 3])

    for g in grams:
        digest = hashlib.blake2b(g.encode("utf-8"), digest_size=8).digest()
        h = int.from_bytes(digest[:4], "little")
        sign = 1.0 if (digest[4] & 1) == 0 else -1.0
        bucket = rem_start + (h % rem_span)
        vec[bucket] += sign * 0.7

    return _normalize(vec)


def cosine_similarity(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b, strict=False))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if na <= 1e-12 or nb <= 1e-12:
        return 0.0
    return dot / (na * nb)


def format_pgvector_literal(vec: list[float]) -> str:
    return "[" + ",".join(f"{v:.6f}" for v in vec) + "]"


async def persist_asset_embedding(session: AsyncSession, row: MediaAssetRow) -> list[float]:
    vec = embed_text(build_asset_search_text(row))
    row.embedding_model = EMBEDDING_MODEL
    row.embedding_json = vec
    session.add(row)
    await session.flush()

    bind = session.get_bind()
    if bind is not None and bind.dialect.name == "postgresql":
        try:
            await session.execute(
                text(
                    "UPDATE media_assets SET embedding = CAST(:vec AS vector) "
                    "WHERE media_asset_id = :aid"
                ),
                {"vec": format_pgvector_literal(vec), "aid": row.media_asset_id},
            )
        except Exception:
            # Column may not exist on fresh test DBs created solely via create_all
            pass
    return vec


async def search_media_semantic(
    session: AsyncSession,
    query: str,
    *,
    kinds: list[str] | None = None,
    project_id: str | None = None,
    limit: int = 20,
    min_score: float = 0.05,
) -> list[tuple[MediaAssetRow, float]]:
    """Rank MediaAssetRow objects by pgvector HNSW cosine distance (PG) or cosine similarity (SQLite)."""
    q_clean = (query or "").strip()
    if not q_clean:
        stmt = select(MediaAssetRow)
        if kinds:
            stmt = stmt.where(MediaAssetRow.kind.in_(kinds))
        if project_id is not None:
            stmt = stmt.where(MediaAssetRow.project_id == project_id)
        stmt = stmt.order_by(MediaAssetRow.created_at.desc()).limit(limit)
        return [(r, 1.0) for r in (await session.execute(stmt)).scalars().all()]

    q_vec = embed_text(q_clean)
    bind = session.get_bind()

    if bind is not None and bind.dialect.name == "postgresql":
        try:
            clauses = ["embedding IS NOT NULL"]
            params: dict[str, Any] = {
                "qvec": format_pgvector_literal(q_vec),
                "limit": limit,
            }
            if kinds:
                clauses.append("kind = ANY(:kinds)")
                params["kinds"] = list(kinds)
            if project_id is not None:
                clauses.append("project_id = :pid")
                params["pid"] = project_id
            where_sql = " AND ".join(clauses)
            sql = text(
                f"SELECT media_asset_id, 1 - (embedding <=> CAST(:qvec AS vector)) AS score "
                f"FROM media_assets WHERE {where_sql} "
                f"ORDER BY embedding <=> CAST(:qvec AS vector) ASC LIMIT :limit"
            )
            res = (await session.execute(sql, params)).all()
            if res:
                ids = [r[0] for r in res]
                score_map = {r[0]: float(r[1]) for r in res}
                rows = (
                    await session.execute(
                        select(MediaAssetRow).where(MediaAssetRow.media_asset_id.in_(ids))
                    )
                ).scalars().all()
                ranked = [(r, score_map.get(r.media_asset_id, 0.0)) for r in rows]
                ranked.sort(key=lambda item: item[1], reverse=True)
                filtered = [(r, round(s, 4)) for r, s in ranked if s >= min_score]
                if filtered:
                    return filtered
        except Exception:
            pass

    # Portable fallback (SQLite tests or rows lacking pgvector column)
    stmt = select(MediaAssetRow)
    if kinds:
        stmt = stmt.where(MediaAssetRow.kind.in_(kinds))
    if project_id is not None:
        stmt = stmt.where(MediaAssetRow.project_id == project_id)
    rows = (await session.execute(stmt)).scalars().all()

    scored: list[tuple[MediaAssetRow, float]] = []
    q_lower = q_clean.lower()
    for row in rows:
        vec = row.embedding_json or embed_text(build_asset_search_text(row))
        sim = cosine_similarity(q_vec, vec)
        # Small boost for exact substring match
        if q_lower in build_asset_search_text(row).lower():
            sim = min(1.0, sim + 0.35)
        if sim >= min_score:
            scored.append((row, round(sim, 4)))
    scored.sort(key=lambda item: item[1], reverse=True)
    return scored[:limit]
