from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import secrets
import socket
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlparse

import jwt
from cryptography.fernet import Fernet, InvalidToken
from fastapi import Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..models.tables import AuditLogRow, EpisodeRow, GroupMemberRow, ProjectMemberRow, ProjectRow

REFRESH_COOKIE_NAME = "vox_refresh_token"
LOGGED_OUT_COOKIE_NAME = "vox_logged_out"

USER_ROLES: tuple[str, ...] = (
    "super_admin",
    "member",
    # Legacy aliases preserved for backward compatibility
    "admin",
    "producer",
    "writer",
    "reviewer_1",
    "reviewer_2",
    "reviewer_3",
)

PROJECT_ROLES: tuple[str, ...] = (
    "producer",
    "editor",
    "reviewer_1",
    "reviewer_2",
    "reviewer_3",
    "viewer",
)

PROJECT_EDIT_ROLES: frozenset[str] = frozenset({"producer", "editor"})
PROJECT_READ_ROLES: frozenset[str] = frozenset(PROJECT_ROLES)
PROJECT_EXPORT_MASTER_ROLES: frozenset[str] = frozenset({"producer", "editor", "reviewer_3"})
CREATOR_SYSTEM_ROLES: tuple[str, ...] = ("super_admin", "admin", "producer", "editor", "writer", "member")

STAGE_ADVANCE_ROLES: dict[str, set[str]] = {
    "draft": {"super_admin", "admin", "producer", "editor", "writer", "reviewer_1", "reviewer_2", "reviewer_3"},
    "review_1": {"super_admin", "admin", "producer", "editor", "writer"},
    "review_2": {"super_admin", "admin", "producer", "reviewer_1"},
    "review_3": {"super_admin", "admin", "producer", "reviewer_2"},
    "final": {"super_admin", "admin", "producer", "reviewer_3"},
}

_ENC_PREFIX = "enc:v1:"

_BLOCKED_HOSTNAMES: frozenset[str] = frozenset(
    {
        "localhost",
        "rustfs",
        "postgres",
        "valkey",
        "redis",
        "api",
        "media-worker",
        "web",
        "metadata",
        "metadata.google.internal",
        "metadata.azure.com",
    }
)


class SSRFBlockedError(ValueError):
    """Raised when an external plugin or media URL targets a prohibited internal host/IP."""


@dataclass(frozen=True)
class AuthenticatedUser:
    user_id: str
    username: str
    display_name: str
    role: str


def is_system_admin(user: AuthenticatedUser | None) -> bool:
    return bool(user is not None and user.role in {"super_admin", "admin"})


# ---------------------------------------------------------------------------
# Fernet Secret Encryption for Plugin API Keys
# ---------------------------------------------------------------------------

def _derive_fernet_key(secret_key: str) -> bytes:
    digest = hashlib.sha256(secret_key.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest)


def encrypt_secret(plaintext: str | None, secret_key: str) -> str | None:
    if not plaintext:
        return None
    if plaintext.startswith(_ENC_PREFIX):
        return plaintext
    f = Fernet(_derive_fernet_key(secret_key))
    token = f.encrypt(plaintext.encode("utf-8")).decode("ascii")
    return f"{_ENC_PREFIX}{token}"


def decrypt_secret(ciphertext: str | None, secret_key: str) -> str | None:
    if not ciphertext:
        return None
    if not ciphertext.startswith(_ENC_PREFIX):
        # Backwards compatibility with legacy unencrypted DB rows
        return ciphertext
    f = Fernet(_derive_fernet_key(secret_key))
    raw_token = ciphertext[len(_ENC_PREFIX) :].encode("ascii")
    try:
        return f.decrypt(raw_token).decode("utf-8")
    except InvalidToken as exc:
        raise ValueError("Failed to decrypt stored plugin API key; check PLUGIN_SECRET_KEY") from exc


def is_encrypted_secret(value: str | None) -> bool:
    return bool(value and value.startswith(_ENC_PREFIX))


# ---------------------------------------------------------------------------
# SSRF Validation
# ---------------------------------------------------------------------------

def _is_disallowed_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    return bool(
        ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    )


def validate_external_url(
    url: str,
    *,
    allow_private: bool = False,
    allowed_hosts: Iterable[str] = (),
) -> str:
    """Validate that an external HTTP(S) URL does not target private/internal infrastructure."""
    cleaned = url.strip()
    parsed = urlparse(cleaned)
    if parsed.scheme.lower() not in {"http", "https"}:
        raise SSRFBlockedError(f"Unsupported URL scheme '{parsed.scheme}'; only http/https allowed")
    host = (parsed.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise SSRFBlockedError("URL hostname is empty")

    if allow_private:
        return cleaned

    allowset = {h.strip().lower().rstrip(".") for h in allowed_hosts if h.strip()}
    if host in allowset:
        return cleaned

    if (
        host in _BLOCKED_HOSTNAMES
        or host.endswith(".localhost")
        or host.endswith(".local")
        or host.endswith(".internal")
    ):
        raise SSRFBlockedError(f"Blocked internal hostname '{host}'")

    # Check literal IP address first
    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        ip_obj = None

    if ip_obj is not None:
        if _is_disallowed_ip(ip_obj):
            raise SSRFBlockedError(f"Blocked private/internal IP address '{host}'")
        return cleaned

    # Resolve DNS if reachable and verify no private/loopback target records
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror:
        # Unresolvable non-blocklisted hostnames (e.g. synthetic test domains like example.invalid)
        return cleaned

    for info in infos:
        addr_str = info[4][0]
        try:
            resolved_ip = ipaddress.ip_address(addr_str)
        except ValueError:
            continue
        if _is_disallowed_ip(resolved_ip):
            raise SSRFBlockedError(
                f"Hostname '{host}' resolves to blocked internal IP '{addr_str}'"
            )

    return cleaned


# ---------------------------------------------------------------------------
# Password Hashing (stdlib scrypt) & JWT (HS256)
# ---------------------------------------------------------------------------

def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**14, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        algo, salt_hex, expected_hex = stored_hash.split("$", 2)
        if algo != "scrypt":
            return False
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(expected_hex)
        actual = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**14, r=8, p=1, dklen=len(expected))
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def create_access_token(
    *,
    user_id: str,
    username: str,
    display_name: str,
    role: str,
    secret_key: str,
    expire_minutes: int = 30,
) -> str:
    now = datetime.now(UTC)
    payload = {
        "sub": user_id,
        "username": username,
        "display_name": display_name,
        "role": role,
        "typ": "access",
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=expire_minutes)).timestamp()),
    }
    return jwt.encode(payload, secret_key, algorithm="HS256")


def create_refresh_token(
    *,
    user_id: str,
    username: str,
    display_name: str,
    role: str,
    secret_key: str,
    expire_days: int = 14,
) -> str:
    now = datetime.now(UTC)
    payload = {
        "sub": user_id,
        "username": username,
        "display_name": display_name,
        "role": role,
        "typ": "refresh",
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(days=expire_days)).timestamp()),
    }
    return jwt.encode(payload, secret_key, algorithm="HS256")


def decode_access_token(token: str, secret_key: str) -> AuthenticatedUser:
    try:
        payload = jwt.decode(token, secret_key, algorithms=["HS256"])
        if payload.get("typ") == "refresh":
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Refresh token cannot be used as Bearer access token",
            )
        return AuthenticatedUser(
            user_id=str(payload["sub"]),
            username=str(payload["username"]),
            display_name=str(payload.get("display_name") or payload["username"]),
            role=str(payload["role"]),
        )
    except HTTPException:
        raise
    except jwt.PyJWTError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"Invalid or expired authentication token: {exc}",
        ) from exc


def decode_refresh_token(token: str, secret_key: str) -> AuthenticatedUser:
    try:
        payload = jwt.decode(token, secret_key, algorithms=["HS256"])
        if payload.get("typ") not in {"refresh", None}:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid refresh token type",
            )
        return AuthenticatedUser(
            user_id=str(payload["sub"]),
            username=str(payload["username"]),
            display_name=str(payload.get("display_name") or payload["username"]),
            role=str(payload["role"]),
        )
    except HTTPException:
        raise
    except jwt.PyJWTError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"Invalid or expired refresh token: {exc}",
        ) from exc


# ---------------------------------------------------------------------------
# FastAPI Auth & RBAC Dependencies + Audit Log
# ---------------------------------------------------------------------------

def extract_bearer_token(request: Request) -> str | None:
    auth_header = request.headers.get("authorization") or request.headers.get("Authorization")
    if not auth_header:
        return None
    parts = auth_header.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authorization header must use Bearer token scheme",
        )
    return parts[1].strip() or None


async def get_optional_user(request: Request) -> AuthenticatedUser | None:
    """Validate Bearer JWT or HttpOnly refresh cookie; enforce presence in strict mode."""
    token = extract_bearer_token(request)
    settings = request.app.state.settings
    if token:
        return decode_access_token(token, settings.plugin_secret_key)
    cookie_token = request.cookies.get(REFRESH_COOKIE_NAME)
    if cookie_token:
        try:
            return decode_refresh_token(cookie_token, settings.plugin_secret_key)
        except HTTPException:
            pass
    if (
        settings.effective_auth_mode() == "strict"
        or request.cookies.get(LOGGED_OUT_COOKIE_NAME) == "1"
    ):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
        )
    # In single_user mode return silent default super_admin so creator tools work zero-friction
    return AuthenticatedUser(
        user_id="usr-admin-seed",
        username=settings.default_admin_username.lower(),
        display_name="系统管理员",
        role="super_admin",
    )


def require_roles(*allowed_roles: str):
    allowed = set(allowed_roles)
    # Treat super_admin as always satisfying admin checks
    if "admin" in allowed:
        allowed.add("super_admin")
    if "super_admin" in allowed:
        allowed.add("admin")

    async def _dep(
        request: Request,
        user: AuthenticatedUser | None = Depends(get_optional_user),
    ) -> AuthenticatedUser | None:
        if user is not None and allowed and user.role not in allowed:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Role '{user.role}' is not permitted; requires one of {sorted(allowed)}",
            )
        return user

    return _dep


def require_system_admin():
    return require_roles("super_admin", "admin")


def require_creator_role():
    """Allow creator/editorial/admin system roles while blocking viewer and reviewer-only roles from billing/write actions."""
    return require_roles(*CREATOR_SYSTEM_ROLES)


async def require_episode_access(
    session: AsyncSession,
    episode_id: str,
    user: AuthenticatedUser | None,
    *,
    allowed_roles: Iterable[str] | None = None,
) -> tuple[EpisodeRow, str]:
    ep = await session.get(EpisodeRow, episode_id)
    if ep is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Episode '{episode_id}' not found",
        )
    role = await require_project_access(session, ep.project_id, user, allowed_roles=allowed_roles)
    return ep, role


async def get_user_group_ids(session: AsyncSession, user_id: str) -> list[str]:
    rows = (
        await session.execute(
            select(GroupMemberRow.group_id).where(GroupMemberRow.user_id == user_id)
        )
    ).scalars().all()
    return [str(g) for g in rows]


async def resolve_project_role(
    session: AsyncSession,
    project_id: str,
    user: AuthenticatedUser | None,
) -> str | None:
    """Resolve effective project role: super_admin -> producer, explicit ProjectMemberRow, legacy role, or group fallback."""
    if user is None:
        return "producer"
    if is_system_admin(user):
        return "producer"
    pm = (
        await session.execute(
            select(ProjectMemberRow).where(
                ProjectMemberRow.project_id == project_id,
                ProjectMemberRow.user_id == user.user_id,
            )
        )
    ).scalars().first()
    if pm is not None:
        return pm.project_role
    proj = await session.get(ProjectRow, project_id)
    if proj is not None:
        if proj.owner_id and proj.owner_id == user.user_id:
            return "producer"
        if proj.group_id:
            gm = (
                await session.execute(
                    select(GroupMemberRow).where(
                        GroupMemberRow.group_id == proj.group_id,
                        GroupMemberRow.user_id == user.user_id,
                    )
                )
            ).scalars().first()
            if gm is not None:
                return "editor" if user.role in {"member", "writer"} else (
                    user.role if user.role in PROJECT_ROLES else "viewer"
                )
        if proj.is_shared:
            return "viewer"
    # Backwards compatibility for legacy system-role test users (writer/producer/reviewer_*)
    if user.role in {"producer", "reviewer_1", "reviewer_2", "reviewer_3"}:
        return user.role
    if user.role == "writer":
        return "editor"
    return None


async def require_project_access(
    session: AsyncSession,
    project_id: str,
    user: AuthenticatedUser | None,
    *,
    allowed_roles: Iterable[str] | None = None,
) -> str:
    role = await resolve_project_role(session, project_id, user)
    if role is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have access to this project",
        )
    if allowed_roles is not None and role not in set(allowed_roles):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Project role '{role}' is not permitted for this action; requires {sorted(set(allowed_roles))}",
        )
    return role


def ensure_stage_advance_permission(
    user: AuthenticatedUser | None,
    target_stage: str,
    *,
    project_role: str | None = None,
) -> None:
    """Enforce RBAC on review stage transitions using project role or legacy system role."""
    if user is None:
        return
    if is_system_admin(user):
        return
    allowed = STAGE_ADVANCE_ROLES.get(target_stage, {"super_admin", "admin"})
    effective = project_role or user.role
    if effective not in allowed and user.role not in allowed:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Role '{effective}' cannot advance episode to '{target_stage}'; requires {sorted(allowed)}",
        )


async def ensure_project_review_permission(
    session: AsyncSession,
    project_id: str,
    user: AuthenticatedUser | None,
    target_stage: str,
) -> None:
    if user is None or is_system_admin(user):
        return
    proj_role = await resolve_project_role(session, project_id, user)
    ensure_stage_advance_permission(user, target_stage, project_role=proj_role)


def record_audit_log(
    session: AsyncSession,
    *,
    user: AuthenticatedUser | None,
    action: str,
    resource_type: str,
    resource_id: str,
    detail: dict[str, Any] | None = None,
) -> None:
    session.add(
        AuditLogRow(
            user_id=user.user_id if user else "anonymous-dev",
            username=user.username if user else "anonymous-dev",
            role=user.role if user else "dev",
            action=action,
            resource_type=resource_type,
            resource_id=resource_id,
            detail_json=dict(detail or {}),
            created_at=datetime.now(UTC),
        )
    )
