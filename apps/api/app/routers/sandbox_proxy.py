"""Controlled Unix Domain Socket proxy for audio sandboxes + authenticated REST endpoints (v5.0)."""
from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from vox_contracts import ASRQARequest, PluginCapability, SandboxStatus, TTSRequest

from ..core.database import yield_session
from ..core.security import (
    PROJECT_EDIT_ROLES,
    AuthenticatedUser,
    get_optional_user,
    is_system_admin,
    require_episode_access,
    resolve_project_role,
)
from ..harness.workspace_mirror import apply_workspace_to_studio
from ..models.tables import EpisodeRow, MediaAssetRow
from ..services.embeddings import search_media_semantic

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1", tags=["sandbox"])


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


def _require_auth_user(user: AuthenticatedUser | None, request: Request) -> AuthenticatedUser:
    if user is not None:
        return user
    # In single_user mode get_optional_user returns seeded admin; strict mode already raises 401.
    settings = request.app.state.settings
    if settings.effective_auth_mode() == "strict":
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="需要登录后操作沙箱")
    return AuthenticatedUser(
        user_id="usr-admin-seed",
        username="admin",
        display_name="系统管理员",
        role="admin",
    )


class EpisodePlanUpdateRequest(BaseModel):
    plan_md: str = Field(max_length=200_000)


@router.get("/sandbox/status", response_model=SandboxStatus)
async def get_sandbox_status(
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> SandboxStatus:
    actor = _require_auth_user(user, request)
    mgr = request.app.state.sandbox_manager
    data = await mgr.get_status(session, actor.user_id)
    return SandboxStatus.model_validate(data)


@router.post("/sandbox/reset", response_model=SandboxStatus)
async def reset_my_sandbox(
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> SandboxStatus:
    actor = _require_auth_user(user, request)
    mgr = request.app.state.sandbox_manager
    data = await mgr.reset_sandbox(session, actor.user_id)
    return SandboxStatus.model_validate(data)


@router.get("/episodes/{episode_id}/plan")
async def get_episode_plan(
    episode_id: str,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ep, _ = await require_episode_access(session, episode_id, user)
    plan_md = ep.active_plan_md or (
        f"# 制作清单 · {ep.title}\n\n"
        "- [ ] 剧本定稿与分场校验\n"
        "- [ ] 角色配音与 Take 听检\n"
        "- [ ] 音效/底噪铺轨（可复用 520 音效库）\n"
        "- [ ] 广电响度质检（-23 LUFS / <= -1.5 dBTP）\n"
    )
    return {
        "episode_id": ep.episode_id,
        "workspace_revision": int(ep.workspace_revision or 1),
        "plan_md": plan_md,
    }


@router.put("/episodes/{episode_id}/plan")
async def update_episode_plan(
    episode_id: str,
    payload: EpisodePlanUpdateRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    ep, _ = await require_episode_access(session, episode_id, user, allowed_roles=PROJECT_EDIT_ROLES)
    ep.active_plan_md = payload.plan_md
    ep.updated_at = _utc_now()
    session.add(ep)
    await session.commit()
    await session.refresh(ep)

    # Mirror immediately into active user workspace if present
    actor_id = user.user_id if user else "usr-admin-seed"
    mgr = request.app.state.sandbox_manager
    ep_dir = mgr.workspace_dir(actor_id) / re.sub(r"[^a-zA-Z0-9._-]", "_", episode_id)
    if ep_dir.exists():
        try:
            (ep_dir / "plan.md").write_text(payload.plan_md, encoding="utf-8")
        except OSError:
            pass

    return {
        "episode_id": ep.episode_id,
        "workspace_revision": int(ep.workspace_revision or 1),
        "plan_md": ep.active_plan_md,
    }


# ---------------------------------------------------------------------------
# Per-User Host Unix Domain Socket HTTP Proxy (NO unauthenticated TCP port!)
# ---------------------------------------------------------------------------


def _http_json_response(status_code: int, body: dict[str, Any]) -> bytes:
    reason = {
        200: "OK",
        400: "Bad Request",
        403: "Forbidden",
        404: "Not Found",
        409: "Conflict",
        422: "Unprocessable Entity",
        429: "Too Many Requests",
        500: "Internal Server Error",
    }.get(status_code, "Error")
    raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
    head = (
        f"HTTP/1.1 {status_code} {reason}\r\n"
        f"Content-Type: application/json; charset=utf-8\r\n"
        f"Content-Length: {len(raw)}\r\n"
        f"Connection: close\r\n\r\n"
    ).encode("ascii")
    return head + raw


class SandboxUnixProxyServer:
    """Minimal HTTP/1.1 server bound strictly to one user's host Unix Domain Socket."""

    def __init__(
        self,
        socket_path: Path,
        *,
        app_state: Any,
        bound_user: AuthenticatedUser,
        bound_session_id: str | None = None,
    ) -> None:
        self.socket_path = socket_path
        self.app_state = app_state
        self.bound_user = bound_user
        self.bound_session_id = bound_session_id
        self._server: asyncio.AbstractServer | None = None

    async def start(self) -> None:
        self.socket_path.parent.mkdir(parents=True, exist_ok=True)
        if self.socket_path.exists():
            try:
                self.socket_path.unlink()
            except OSError:
                pass
        self._server = await asyncio.start_unix_server(
            self._handle_conn,
            path=str(self.socket_path),
        )
        try:
            # Accessible to container UID 10001 inside user-private mounted sock_dir
            os.chmod(self.socket_path, 0o666)
        except OSError:
            pass

    async def stop(self) -> None:
        if self._server is not None:
            self._server.close()
            try:
                await self._server.wait_closed()
            except Exception:
                pass
            self._server = None
        if self.socket_path.exists():
            try:
                self.socket_path.unlink()
            except OSError:
                pass

    async def _handle_conn(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            header_bytes = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=15.0)
            lines = header_bytes.decode("latin-1").split("\r\n")
            req_line = lines[0].split()
            if len(req_line) < 2:
                writer.write(_http_json_response(400, {"ok": False, "error": "Malformed HTTP request"}))
                await writer.drain()
                return
            method, path = req_line[0].upper(), req_line[1].split("?", 1)[0]
            content_len = 0
            for hl in lines[1:]:
                if hl.lower().startswith("content-length:"):
                    content_len = int(hl.split(":", 1)[1].strip())
            body_bytes = await asyncio.wait_for(reader.readexactly(content_len), timeout=60.0) if content_len > 0 else b"{}"
            payload = json.loads(body_bytes.decode("utf-8")) if body_bytes.strip() else {}

            if method != "POST":
                writer.write(_http_json_response(404, {"ok": False, "error": "Only POST proxy routes supported"}))
                await writer.drain()
                return

            status_code, resp_body = await self._dispatch(path, payload)
            writer.write(_http_json_response(status_code, resp_body))
            await writer.drain()
        except Exception as exc:
            logger.exception("Sandbox proxy error: %s", exc)
            try:
                writer.write(_http_json_response(500, {"ok": False, "error": str(exc)}))
                await writer.drain()
            except Exception:
                pass
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass

    async def _dispatch(self, path: str, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        # Always trust ONLY self.bound_user (ignore any user_id spoofed by container!)
        user = self.bound_user
        async with self.app_state.session_factory() as session:
            if path == "/proxy/assets/fetch":
                return await self._proxy_fetch_asset(session, user, payload)
            if path == "/proxy/audio/inspect":
                return await self._proxy_inspect_audio(session, user, payload)
            if path == "/proxy/workspace/apply":
                return await self._proxy_apply_workspace(session, user, payload)
            if path == "/proxy/ai/invoke":
                return await self._proxy_ai_invoke(session, user, payload)
        return 404, {"ok": False, "error": f"Unknown proxy endpoint: {path}"}

    async def _proxy_fetch_asset(
        self,
        session: AsyncSession,
        user: AuthenticatedUser,
        payload: dict[str, Any],
    ) -> tuple[int, dict[str, Any]]:
        asset_id = str(payload.get("asset_id") or "").strip()
        ep_id = str(payload.get("episode_id") or "").strip()
        if not asset_id or not ep_id:
            return 400, {"ok": False, "error": "asset_id and episode_id are required"}

        ep = await session.get(EpisodeRow, ep_id)
        if ep is None:
            return 404, {"ok": False, "error": f"Episode '{ep_id}' not found"}
        if not is_system_admin(user):
            role = await resolve_project_role(session, ep.project_id, user)
            if role is None:
                return 403, {"ok": False, "error": "无权访问该剧集"}

        row = await session.get(MediaAssetRow, asset_id)
        if row is None:
            return 404, {"ok": False, "error": f"Asset '{asset_id}' not found"}
        if row.project_id and row.project_id != ep.project_id and not is_system_admin(user):
            return 403, {"ok": False, "error": "无权跨项目拉取私有素材"}

        raw = await self.app_state.storage.download_bytes(row.master_s3_key)
        ep_dir = self.app_state.sandbox_manager.episode_workspace_dir(user.user_id, ep_id)
        dest = ep_dir / "assets" / f"{asset_id}.wav"
        dest.write_bytes(raw)
        return 200, {
            "ok": True,
            "asset_id": asset_id,
            "name": row.name,
            "kind": row.kind,
            "workspace_path": f"assets/{asset_id}.wav",
            "bytes": len(raw),
            "duration_ms": int(row.duration_ms or 0),
        }

    async def _proxy_inspect_audio(
        self,
        session: AsyncSession,
        user: AuthenticatedUser,
        payload: dict[str, Any],
    ) -> tuple[int, dict[str, Any]]:
        from ..harness.atomic_tools import inspect_audio_file

        ep_id = str(payload.get("episode_id") or "").strip() or None
        rel_path = str(payload.get("file_path") or "").strip()
        if not rel_path:
            return 400, {"ok": False, "error": "file_path is required"}
        base_dir = (
            self.app_state.sandbox_manager.episode_workspace_dir(user.user_id, ep_id)
            if ep_id
            else self.app_state.sandbox_manager.workspace_dir(user.user_id)
        )
        fpath = (base_dir / rel_path).resolve()
        if not str(fpath).startswith(str(base_dir.resolve())):
            return 403, {"ok": False, "error": "禁止越界访问沙箱目录外文件"}
        report = await inspect_audio_file(
            session,
            self.app_state,
            file_path=fpath,
            episode_id=ep_id,
            expected_text=payload.get("expected_text"),
            target_lufs=float(payload.get("target_lufs") if payload.get("target_lufs") is not None else -23.0),
            target_duration_sec=(
                float(payload["target_duration_sec"])
                if payload.get("target_duration_sec") is not None
                else None
            ),
        )
        return 200, {"ok": True, "report": report}

    async def _proxy_apply_workspace(
        self,
        session: AsyncSession,
        user: AuthenticatedUser,
        payload: dict[str, Any],
    ) -> tuple[int, dict[str, Any]]:
        ep_id = str(payload.get("episode_id") or "").strip()
        summary = str(payload.get("summary") or "沙箱音频改动").strip()
        if not ep_id:
            return 400, {"ok": False, "error": "episode_id is required"}
        ep = await session.get(EpisodeRow, ep_id)
        if ep is None:
            return 404, {"ok": False, "error": f"Episode '{ep_id}' not found"}
        if not is_system_admin(user):
            role = await resolve_project_role(session, ep.project_id, user)
            if role not in PROJECT_EDIT_ROLES:
                return 403, {"ok": False, "error": "当前项目角色无权写入工程"}

        ep_dir = self.app_state.sandbox_manager.episode_workspace_dir(user.user_id, ep_id)
        res = await apply_workspace_to_studio(
            session,
            self.app_state,
            user=user,
            episode_id=ep_id,
            workspace_ep_dir=ep_dir,
            summary=summary,
            changed_files=payload.get("changed_files"),
            create_snapshot=bool(payload.get("create_snapshot", True)),
        )
        return int(res.pop("status_code", 200 if res.get("ok") else 409)), res

    async def _proxy_ai_invoke(
        self,
        session: AsyncSession,
        user: AuthenticatedUser,
        payload: dict[str, Any],
    ) -> tuple[int, dict[str, Any]]:
        action = str(payload.get("action") or "").strip().lower()
        ep_id = str(payload.get("episode_id") or "").strip() or None
        params = dict(payload.get("params") or {})

        if action == "sfx_search":
            q = str(params.get("query") or "")
            kinds = params.get("kinds") or ["sfx", "room_tone", "bgm"]
            limit = min(50, max(1, int(params.get("limit") or 10)))
            rows = await search_media_semantic(session, q, kinds=kinds, limit=limit)
            return 200, {
                "ok": True,
                "action": "sfx_search",
                "hits": [
                    {
                        "media_asset_id": r.media_asset_id,
                        "name": r.name,
                        "kind": r.kind,
                        "duration_ms": int(r.duration_ms or 0),
                        "content_tags": r.content_tags_json or {},
                    }
                    for r, _score in rows
                ],
            }

        if action in {"tts", "seed_audio"}:
            items = params.get("items")
            if isinstance(items, list) and len(items) > 10 and not params.get("approved"):
                return 403, {
                    "ok": False,
                    "requires_approval": True,
                    "error": f"单次批量生成超过 10 条（请求 {len(items)} 条），请先在网页端审批确认后再执行",
                }
            text = str(params.get("text") or "").strip()
            if not text:
                return 400, {"ok": False, "error": "text is required for tts/seed_audio"}
            reg = self.app_state.plugin_registry
            plugin_id = params.get("plugin_id")
            if action == "seed_audio" and not plugin_id:
                plugin_id = "jimeng-seed-audio"
            req = TTSRequest(
                text=text,
                voice_id=params.get("voice_id"),
                emotion_tag=params.get("emotion_tag"),
                speed_factor=float(params.get("speed_factor") or 1.0),
                params=dict(params.get("extra_params") or {}),
            )
            _, resp_dict = await reg.invoke(
                session,
                PluginCapability.TTS,
                payload=req.model_dump(mode="json"),
                plugin_id=plugin_id,
                user_id=user.user_id,
            )
            out_path: str | None = None
            audio_b64 = resp_dict.get("audio_b64")
            if ep_id and audio_b64:
                ep_dir = self.app_state.sandbox_manager.episode_workspace_dir(user.user_id, ep_id)
                fname = re.sub(r"[^a-zA-Z0-9._-]", "_", str(params.get("output_name") or f"tts_{int(asyncio.get_event_loop().time() * 1000)}"))
                if not fname.endswith(".wav"):
                    fname += ".wav"
                dest = ep_dir / "outputs" / fname
                dest.write_bytes(base64.b64decode(audio_b64))
                out_path = f"outputs/{fname}"
            return 200, {
                "ok": True,
                "action": action,
                "output_path": out_path,
                "duration_ms": int(resp_dict.get("duration_ms") or 0),
                "sample_rate": int(resp_dict.get("sample_rate") or 48000),
            }

        if action == "asr":
            if not ep_id or not params.get("file_path"):
                return 400, {"ok": False, "error": "episode_id and file_path are required for asr"}
            ep_dir = self.app_state.sandbox_manager.episode_workspace_dir(user.user_id, ep_id)
            fpath = (ep_dir / str(params["file_path"])).resolve()
            if not str(fpath).startswith(str(ep_dir.resolve())) or not fpath.exists():
                return 404, {"ok": False, "error": "audio file not found in workspace"}
            reg = self.app_state.plugin_registry
            req = ASRQARequest(
                expected_text=str(params.get("expected_text") or ""),
                audio_b64=base64.b64encode(fpath.read_bytes()).decode("ascii"),
            )
            _, resp_dict = await reg.invoke(
                session,
                PluginCapability.ASR_QA,
                payload=req.model_dump(mode="json"),
                user_id=user.user_id,
            )
            return 200, {"ok": True, "action": "asr", "qa_report": resp_dict.get("qa_report") or {}}

        return 400, {"ok": False, "error": f"Unsupported action: {action}"}


async def ensure_user_proxy_server(
    app_state: Any,
    user: AuthenticatedUser,
    *,
    session_id: str | None = None,
) -> Path:
    mgr = app_state.sandbox_manager
    sock_path = mgr.sock_path(user.user_id)
    existing = mgr._proxy_servers.get(user.user_id)
    if existing is not None and sock_path.exists():
        existing.bound_session_id = session_id or existing.bound_session_id
        return sock_path
    srv = SandboxUnixProxyServer(
        sock_path,
        app_state=app_state,
        bound_user=user,
        bound_session_id=session_id,
    )
    await srv.start()
    mgr._proxy_servers[user.user_id] = srv
    return sock_path
