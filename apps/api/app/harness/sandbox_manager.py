"""Per-user isolated audio sandbox pool manager (Docker hardened + local test fallback)."""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import re
import shutil
import subprocess
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.config import Settings
from ..models.tables import SandboxInstanceRow

logger = logging.getLogger(__name__)

_MEMORY_RE = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*([kmg]?b?)?\s*$", re.IGNORECASE)


def _utc_now() -> datetime:
    return datetime.now(UTC)


def parse_memory_mb(mem_str: str) -> int:
    m = _MEMORY_RE.match(mem_str or "2g")
    if not m:
        return 2048
    val = float(m.group(1))
    unit = (m.group(2) or "m").lower().rstrip("b")
    if unit == "g":
        return max(64, int(round(val * 1024)))
    if unit == "k":
        return max(64, int(round(val / 1024)))
    return max(64, int(round(val)))


def _user_slug(user_id: str) -> str:
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", user_id)[:24] or "user"
    digest = hashlib.sha256(user_id.encode("utf-8")).hexdigest()[:10]
    return f"{safe}-{digest}"


def compute_dir_size_mb(path: Path) -> float:
    if not path.exists():
        return 0.0
    total = 0
    for root, _, files in os.walk(path):
        for fname in files:
            fpath = Path(root) / fname
            try:
                total += fpath.stat().st_size
            except OSError:
                continue
    return round(total / (1024 * 1024), 2)


def _docker_available(image: str) -> bool:
    if shutil.which("docker") is None:
        return False
    try:
        r = subprocess.run(
            ["docker", "image", "inspect", image],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return r.returncode == 0
    except Exception:
        return False


def build_docker_run_args(
    *,
    container_name: str,
    image: str,
    workspace_dir: Path,
    sock_dir: Path,
    cpu_limit: float,
    memory_limit: str,
) -> list[str]:
    """Build hardened Docker run command matching VoxStudio v5.0 sandbox security rules."""
    return [
        "docker",
        "run",
        "-d",
        "--name",
        container_name,
        "--network",
        "none",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=512m",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--pids-limit",
        "128",
        "--cpus",
        str(cpu_limit),
        "--memory",
        memory_limit,
        "--memory-swap",
        memory_limit,
        "--user",
        "10001:10001",
        "-e",
        "HOME=/workspace",
        "-e",
        "VOX_PROXY_SOCKET=/run/vox/proxy.sock",
        "-v",
        f"{workspace_dir.resolve()}:/workspace:rw",
        "-v",
        f"{sock_dir.resolve()}:/run/vox:rw",
        image,
        "sleep",
        "infinity",
    ]


class SandboxManager:
    """Manages per-user sandbox directories, hardened Docker containers, concurrency & idle TTL."""

    def __init__(self, settings: Settings, session_factory: Any) -> None:
        self.settings = settings
        self.session_factory = session_factory
        self._lock = asyncio.Lock()
        self._proxy_servers: dict[str, Any] = {}
        self._resolved_backend: str | None = None

    @property
    def backend(self) -> str:
        if self._resolved_backend is None:
            pref = self.settings.sandbox_backend
            if pref == "docker":
                self._resolved_backend = "docker"
            elif pref == "local":
                self._resolved_backend = "local"
            else:
                self._resolved_backend = (
                    "docker" if _docker_available(self.settings.sandbox_image) else "local"
                )
        return self._resolved_backend

    def user_root(self, user_id: str) -> Path:
        return Path(self.settings.sandbox_root_dir) / _user_slug(user_id)

    def workspace_dir(self, user_id: str) -> Path:
        p = self.user_root(user_id) / "workspace"
        p.mkdir(parents=True, exist_ok=True)
        return p

    def sock_dir(self, user_id: str) -> Path:
        p = self.user_root(user_id) / "run"
        p.mkdir(parents=True, exist_ok=True)
        return p

    def sock_path(self, user_id: str) -> Path:
        return self.sock_dir(user_id) / "proxy.sock"

    def episode_workspace_dir(self, user_id: str, episode_id: str) -> Path:
        safe_ep = re.sub(r"[^a-zA-Z0-9._-]", "_", episode_id)
        p = self.workspace_dir(user_id) / safe_ep
        p.mkdir(parents=True, exist_ok=True)
        (p / "assets").mkdir(exist_ok=True)
        (p / "outputs").mkdir(exist_ok=True)
        if self.backend == "docker":
            for d in (p, p / "assets", p / "outputs"):
                try:
                    os.chmod(d, 0o777)
                except OSError:
                    pass
        return p

    def container_name(self, user_id: str) -> str:
        return f"voxsbx-{_user_slug(user_id).lower()}"

    async def _get_or_create_row(self, session: AsyncSession, user_id: str) -> SandboxInstanceRow:
        row = (
            await session.execute(
                select(SandboxInstanceRow).where(SandboxInstanceRow.user_id == user_id)
            )
        ).scalars().first()
        if row is None:
            now = _utc_now()
            row = SandboxInstanceRow(
                sandbox_id=f"sbx-{uuid.uuid4().hex[:10]}",
                user_id=user_id,
                container_id=None,
                status="stopped",
                active_episode_id=None,
                cpu_limit=float(self.settings.sandbox_cpu_limit),
                memory_limit_mb=parse_memory_mb(self.settings.sandbox_memory_limit),
                disk_used_mb=compute_dir_size_mb(self.user_root(user_id) / "workspace"),
                last_active_at=now,
                created_at=now,
            )
            session.add(row)
            await session.flush()
        return row

    async def _active_count(self, session: AsyncSession, exclude_user_id: str | None = None) -> int:
        rows = (
            await session.execute(
                select(SandboxInstanceRow).where(
                    SandboxInstanceRow.status.in_(["starting", "running", "idle"])
                )
            )
        ).scalars().all()
        return sum(1 for r in rows if r.user_id != exclude_user_id)

    async def ensure_sandbox(
        self,
        session: AsyncSession,
        user_id: str,
        *,
        episode_id: str | None = None,
    ) -> SandboxInstanceRow:
        """Ensure an isolated sandbox is ready for `user_id`, enforcing global max concurrency."""
        if not self.settings.sandbox_enabled:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="音频沙箱池当前已禁用（SANDBOX_ENABLED=false）",
            )
        async with self._lock:
            await self.reap_idle_sandboxes(session=session)
            row = await self._get_or_create_row(session, user_id)
            now = _utc_now()

            ws = self.workspace_dir(user_id)
            sd = self.sock_dir(user_id)
            # Make host directories writable by container UID 10001 when running Docker on Linux
            if self.backend == "docker":
                for d in (ws, sd):
                    try:
                        os.chmod(d, 0o777)
                    except OSError:
                        pass

            disk_mb = compute_dir_size_mb(ws)
            if disk_mb > float(self.settings.sandbox_disk_quota_mb):
                raise HTTPException(
                    status_code=status.HTTP_507_INSUFFICIENT_STORAGE,
                    detail=f"沙箱磁盘空间已超出配额（{disk_mb:.1f} MB / {self.settings.sandbox_disk_quota_mb} MB），请先清理临时文件或重置沙箱",
                )

            if row.status not in {"running", "idle"}:
                other_active = await self._active_count(session, exclude_user_id=user_id)
                if other_active >= int(self.settings.sandbox_max_concurrent):
                    raise HTTPException(
                        status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                        detail=f"沙箱并发已达上限（{other_active} / {self.settings.sandbox_max_concurrent}），请稍候再试",
                    )
                if self.backend == "docker":
                    cname = self.container_name(user_id)
                    await asyncio.to_thread(self._ensure_docker_container, cname, ws, sd)
                    row.container_id = cname
                else:
                    row.container_id = f"local-{_user_slug(user_id)}"

            row.status = "running"
            row.active_episode_id = episode_id or row.active_episode_id
            row.disk_used_mb = disk_mb
            row.last_active_at = now
            session.add(row)
            await session.commit()
            await session.refresh(row)
            return row

    def _ensure_docker_container(self, cname: str, ws: Path, sd: Path) -> str:
        insp = subprocess.run(
            ["docker", "inspect", "-f", "{{.State.Running}}", cname],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if insp.returncode == 0:
            if insp.stdout.strip() == "true":
                return cname
            subprocess.run(["docker", "rm", "-f", cname], capture_output=True, timeout=15)

        cmd = build_docker_run_args(
            container_name=cname,
            image=self.settings.sandbox_image,
            workspace_dir=ws,
            sock_dir=sd,
            cpu_limit=float(self.settings.sandbox_cpu_limit),
            memory_limit=self.settings.sandbox_memory_limit,
        )
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        if res.returncode != 0:
            raise RuntimeError(f"Failed to start sandbox container '{cname}': {res.stderr or res.stdout}")
        return cname

    def _remove_docker_container(self, cname: str | None) -> None:
        if not cname or cname.startswith("local-"):
            return
        if shutil.which("docker") is None:
            return
        try:
            subprocess.run(["docker", "rm", "-f", cname], capture_output=True, timeout=15)
        except Exception as exc:
            logger.warning("Failed removing sandbox container %s: %s", cname, exc)

    async def exec_command(
        self,
        session: AsyncSession,
        user_id: str,
        command: str,
        *,
        episode_id: str | None = None,
        timeout_s: int | None = None,
        max_output_bytes: int = 32768,
    ) -> dict[str, Any]:
        row = await self.ensure_sandbox(session, user_id, episode_id=episode_id)
        effective_timeout = int(timeout_s or self.settings.sandbox_cmd_timeout_seconds)
        t0 = time.monotonic()

        if self.backend == "docker":
            workdir = f"/workspace/{re.sub(r'[^a-zA-Z0-9._-]', '_', episode_id)}" if episode_id else "/workspace"
            argv = [
                "docker",
                "exec",
                "-w",
                workdir,
                str(row.container_id),
                "bash",
                "-lc",
                command,
            ]
            proc_env = None
        else:
            workdir_path = (
                self.episode_workspace_dir(user_id, episode_id)
                if episode_id
                else self.workspace_dir(user_id)
            )
            workdir = str(workdir_path)
            argv = ["bash", "-lc", command]
            # Strip ALL sensitive API/DB/RustFS secrets from local fallback environment!
            proc_env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": str(self.workspace_dir(user_id)),
                "VOX_PROXY_SOCKET": str(self.sock_path(user_id)),
                "LC_ALL": "C.UTF-8",
            }

        timed_out = False
        try:
            proc = await asyncio.create_subprocess_exec(
                *argv,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=None if self.backend == "docker" else workdir,
                env=proc_env,
            )
            try:
                stdout_b, stderr_b = await asyncio.wait_for(
                    proc.communicate(),
                    timeout=effective_timeout,
                )
                exit_code = int(proc.returncode or 0)
            except TimeoutError:
                timed_out = True
                proc.kill()
                stdout_b, stderr_b = await proc.communicate()
                exit_code = -1
        except Exception as exc:
            return {
                "exit_code": 1,
                "stdout": "",
                "stderr": str(exc),
                "duration_ms": int((time.monotonic() - t0) * 1000),
                "timed_out": False,
                "backend": self.backend,
            }

        row.last_active_at = _utc_now()
        row.disk_used_mb = compute_dir_size_mb(self.workspace_dir(user_id))
        session.add(row)
        await session.commit()

        return {
            "exit_code": exit_code,
            "stdout": stdout_b[:max_output_bytes].decode("utf-8", errors="replace"),
            "stderr": stderr_b[:max_output_bytes].decode("utf-8", errors="replace"),
            "duration_ms": int((time.monotonic() - t0) * 1000),
            "timed_out": timed_out,
            "backend": self.backend,
        }

    async def get_status(self, session: AsyncSession, user_id: str) -> dict[str, Any]:
        row = await self._get_or_create_row(session, user_id)
        ws = self.workspace_dir(user_id)
        row.disk_used_mb = compute_dir_size_mb(ws)
        session.add(row)
        await session.commit()
        active_cnt = await self._active_count(session)
        return {
            "sandbox_id": row.sandbox_id,
            "user_id": row.user_id,
            "status": row.status,
            "active_episode_id": row.active_episode_id,
            "active_count": active_cnt,
            "max_concurrent": int(self.settings.sandbox_max_concurrent),
            "cpu_limit": float(row.cpu_limit),
            "memory_limit_mb": int(row.memory_limit_mb),
            "disk_used_mb": float(row.disk_used_mb),
            "disk_quota_mb": int(self.settings.sandbox_disk_quota_mb),
            "backend": self.backend,
            "last_active_at": row.last_active_at.isoformat() if row.last_active_at else None,
        }

    async def reset_sandbox(self, session: AsyncSession, user_id: str) -> dict[str, Any]:
        async with self._lock:
            row = await self._get_or_create_row(session, user_id)
            if self.backend == "docker":
                await asyncio.to_thread(self._remove_docker_container, row.container_id)
            srv = self._proxy_servers.pop(user_id, None)
            if srv is not None:
                await srv.stop()
            ws = self.workspace_dir(user_id)
            for child in ws.iterdir():
                if child.is_dir():
                    shutil.rmtree(child, ignore_errors=True)
                else:
                    try:
                        child.unlink()
                    except OSError:
                        pass
            row.container_id = None
            row.status = "stopped"
            row.disk_used_mb = 0.0
            row.active_episode_id = None
            row.last_active_at = _utc_now()
            session.add(row)
            await session.commit()
            await session.refresh(row)
        return await self.get_status(session, user_id)

    async def reap_idle_sandboxes(self, session: AsyncSession | None = None) -> int:
        ttl_s = max(1, int(self.settings.sandbox_idle_ttl_seconds))
        cutoff = _utc_now() - timedelta(seconds=ttl_s)
        reaped = 0

        async def _reap_in(s: AsyncSession) -> int:
            nonlocal reaped
            rows = (
                await s.execute(
                    select(SandboxInstanceRow).where(
                        SandboxInstanceRow.status.in_(["running", "idle"])
                    )
                )
            ).scalars().all()
            for r in rows:
                la = r.last_active_at
                if la.tzinfo is None:
                    la = la.replace(tzinfo=UTC)
                if la <= cutoff:
                    if self.backend == "docker":
                        await asyncio.to_thread(self._remove_docker_container, r.container_id)
                    srv = self._proxy_servers.pop(r.user_id, None)
                    if srv is not None:
                        await srv.stop()
                    r.container_id = None
                    r.status = "stopped"
                    r.disk_used_mb = compute_dir_size_mb(self.workspace_dir(r.user_id))
                    s.add(r)
                    reaped += 1
            if reaped > 0:
                await s.commit()
            return reaped

        if session is not None:
            return await _reap_in(session)
        async with self.session_factory() as own_session:
            return await _reap_in(own_session)

    async def close_all(self) -> None:
        for uid, srv in list(self._proxy_servers.items()):
            try:
                await srv.stop()
            except Exception:
                pass
            self._proxy_servers.pop(uid, None)
