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
from sqlalchemy.ext.asyncio import AsyncSession

from ..models.tables import AuditLogRow

USER_ROLES: tuple[str, ...] = (
    "admin",
    "producer",
    "writer",
    "reviewer_1",
    "reviewer_2",
    "reviewer_3",
)

STAGE_ADVANCE_ROLES: dict[str, set[str]] = {
    "draft": {"admin", "producer", "writer", "reviewer_1", "reviewer_2", "reviewer_3"},
    "review_1": {"admin", "producer", "writer"},
    "review_2": {"admin", "reviewer_1"},
    "review_3": {"admin", "reviewer_2"},
    "final": {"admin", "reviewer_3"},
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
    expire_minutes: int = 720,
) -> str:
    now = datetime.now(UTC)
    payload = {
        "sub": user_id,
        "username": username,
        "display_name": display_name,
        "role": role,
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=expire_minutes)).timestamp()),
    }
    return jwt.encode(payload, secret_key, algorithm="HS256")


def decode_access_token(token: str, secret_key: str) -> AuthenticatedUser:
    try:
        payload = jwt.decode(token, secret_key, algorithms=["HS256"])
        return AuthenticatedUser(
            user_id=str(payload["sub"]),
            username=str(payload["username"]),
            display_name=str(payload.get("display_name") or payload["username"]),
            role=str(payload["role"]),
        )
    except jwt.PyJWTError as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"Invalid or expired authentication token: {exc}",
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
    """Validate JWT when provided; enforce presence when settings.require_auth is True."""
    token = extract_bearer_token(request)
    settings = request.app.state.settings
    if token:
        return decode_access_token(token, settings.plugin_secret_key)
    if settings.require_auth:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required",
        )
    return None


def require_roles(*allowed_roles: str):
    allowed = set(allowed_roles)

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


def ensure_stage_advance_permission(user: AuthenticatedUser | None, target_stage: str) -> None:
    """Enforce RBAC on review stage transitions whenever a user session is active."""
    if user is None:
        return
    allowed = STAGE_ADVANCE_ROLES.get(target_stage, {"admin"})
    if user.role not in allowed:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Role '{user.role}' cannot advance episode to '{target_stage}'; requires {sorted(allowed)}",
        )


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
