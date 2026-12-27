from __future__ import annotations

import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.database import yield_session
from ..core.security import (
    USER_ROLES,
    AuthenticatedUser,
    create_access_token,
    get_optional_user,
    hash_password,
    record_audit_log,
    require_roles,
    verify_password,
)
from ..models.tables import AuditLogRow, UserRow

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


class RegisterRequest(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=6, max_length=128)
    display_name: str | None = Field(default=None, max_length=128)
    role: str = Field(default="writer")


class LoginRequest(BaseModel):
    username: str
    password: str


def _user_dto(row: UserRow) -> dict[str, Any]:
    return {
        "user_id": row.user_id,
        "username": row.username,
        "display_name": row.display_name,
        "role": row.role,
        "is_active": row.is_active,
        "created_at": row.created_at.isoformat(),
    }


@router.post("/register", status_code=status.HTTP_201_CREATED)
async def register(
    payload: RegisterRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    username = payload.username.strip().lower()
    if payload.role not in USER_ROLES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid role '{payload.role}'; expected one of {list(USER_ROLES)}",
        )
    existing = (
        await session.execute(select(UserRow).where(UserRow.username == username))
    ).scalars().first()
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Username '{username}' already exists",
        )

    # Prevent privilege escalation: self-registration cannot assign admin once an admin exists
    if payload.role == "admin" and (current_user is None or current_user.role != "admin"):
        admin_exists = (
            await session.execute(select(UserRow).where(UserRow.role == "admin"))
        ).scalars().first()
        if admin_exists is not None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only an existing admin can create additional admin accounts",
            )

    row = UserRow(
        user_id=f"usr-{uuid.uuid4().hex[:10]}",
        username=username,
        display_name=(payload.display_name or username).strip(),
        role=payload.role,
        password_hash=hash_password(payload.password),
        is_active=True,
        created_at=datetime.now(UTC),
    )
    session.add(row)
    record_audit_log(
        session,
        user=current_user,
        action="user.register",
        resource_type="user",
        resource_id=row.user_id,
        detail={"username": row.username, "role": row.role},
    )
    await session.commit()
    await session.refresh(row)

    cfg = request.app.state.settings
    token = create_access_token(
        user_id=row.user_id,
        username=row.username,
        display_name=row.display_name,
        role=row.role,
        secret_key=cfg.plugin_secret_key,
        expire_minutes=cfg.jwt_expire_minutes,
    )
    return {"access_token": token, "token_type": "bearer", "user": _user_dto(row)}


@router.post("/login")
async def login(
    payload: LoginRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    username = payload.username.strip().lower()
    row = (
        await session.execute(select(UserRow).where(UserRow.username == username))
    ).scalars().first()
    if row is None or not row.is_active or not verify_password(payload.password, row.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid username or password",
        )
    cfg = request.app.state.settings
    token = create_access_token(
        user_id=row.user_id,
        username=row.username,
        display_name=row.display_name,
        role=row.role,
        secret_key=cfg.plugin_secret_key,
        expire_minutes=cfg.jwt_expire_minutes,
    )
    return {"access_token": token, "token_type": "bearer", "user": _user_dto(row)}


@router.get("/me")
async def get_me(
    request: Request,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    from ..core.security import decode_access_token, extract_bearer_token

    token = extract_bearer_token(request)
    if not token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required")
    user = decode_access_token(token, request.app.state.settings.plugin_secret_key)
    row = await session.get(UserRow, user.user_id)
    if row is None:
        return {
            "user_id": user.user_id,
            "username": user.username,
            "display_name": user.display_name,
            "role": user.role,
            "is_active": True,
        }
    return _user_dto(row)


@router.get("/users")
async def list_users(
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(require_roles("admin", "producer")),
) -> list[dict[str, Any]]:
    rows = (await session.execute(select(UserRow).order_by(UserRow.created_at.asc()))).scalars().all()
    return [_user_dto(r) for r in rows]


@router.get("/audit-logs")
async def list_audit_logs(
    limit: int = Query(default=50, ge=1, le=200),
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(require_roles("admin", "producer", "reviewer_3")),
) -> list[dict[str, Any]]:
    rows = (
        await session.execute(
            select(AuditLogRow).order_by(AuditLogRow.created_at.desc()).limit(limit)
        )
    ).scalars().all()
    return [
        {
            "id": r.id,
            "user_id": r.user_id,
            "username": r.username,
            "role": r.role,
            "action": r.action,
            "resource_type": r.resource_type,
            "resource_id": r.resource_id,
            "detail": r.detail_json,
            "created_at": r.created_at.isoformat(),
        }
        for r in rows
    ]
