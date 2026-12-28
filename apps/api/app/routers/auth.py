from __future__ import annotations

import secrets
import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.database import yield_session
from ..core.security import (
    LOGGED_OUT_COOKIE_NAME,
    PROJECT_ROLES,
    REFRESH_COOKIE_NAME,
    USER_ROLES,
    AuthenticatedUser,
    create_access_token,
    create_refresh_token,
    decode_access_token,
    decode_refresh_token,
    extract_bearer_token,
    get_optional_user,
    hash_password,
    is_system_admin,
    record_audit_log,
    require_roles,
    require_system_admin,
    verify_password,
)
from ..models.tables import (
    AuditLogRow,
    GroupMemberRow,
    InviteTokenRow,
    ProjectMemberRow,
    ProjectRow,
    UserGroupRow,
    UserPreferenceRow,
    UserRow,
)

router = APIRouter(prefix="/api/v1/auth", tags=["auth"])


def _utc_now() -> datetime:
    return datetime.now(UTC)


async def get_db_session(request: Request) -> AsyncIterator[AsyncSession]:
    async for session in yield_session(request.app.state.session_factory):
        yield session


class RegisterRequest(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=6, max_length=128)
    display_name: str | None = Field(default=None, max_length=128)
    role: str = Field(default="member")


class SetupAdminRequest(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=6, max_length=128)
    display_name: str = Field(default="超级管理员", max_length=128)


class LoginRequest(BaseModel):
    username: str
    password: str


class CreateUserRequest(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=6, max_length=128)
    display_name: str = Field(min_length=1, max_length=128)
    role: str = Field(default="member")
    group_id: str | None = None


class UpdateUserRequest(BaseModel):
    display_name: str | None = None
    role: str | None = None
    is_active: bool | None = None
    password: str | None = Field(default=None, min_length=6, max_length=128)


class CreateGroupRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str = ""
    monthly_ai_quota_usd: float | None = Field(default=None, ge=0.0)
    monthly_tts_chars_limit: int | None = Field(default=None, ge=0)


class UpdateGroupRequest(BaseModel):
    name: str | None = None
    description: str | None = None
    monthly_ai_quota_usd: float | None = None
    monthly_tts_chars_limit: int | None = None


class GroupMemberRequest(BaseModel):
    user_id: str
    group_role: str = Field(default="member")


class CreateInviteRequest(BaseModel):
    group_id: str | None = None
    system_role: str = Field(default="member")
    project_id: str | None = None
    project_role: str | None = None
    expires_hours: int = Field(default=72, ge=1, le=720)


class AcceptInviteRequest(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=6, max_length=128)
    display_name: str = Field(min_length=1, max_length=128)


class PreferencesUpdateRequest(BaseModel):
    keybindings_preset: str = Field(default="default")
    keybindings: dict[str, str] = Field(default_factory=dict)
    editor_prefs: dict[str, Any] = Field(default_factory=dict)


def _user_dto(row: UserRow) -> dict[str, Any]:
    return {
        "user_id": row.user_id,
        "username": row.username,
        "display_name": row.display_name,
        "role": row.role,
        "is_system_admin": row.role in {"super_admin", "admin"},
        "is_active": row.is_active,
        "created_at": row.created_at.isoformat(),
    }


def _set_auth_cookies(response: Response, request: Request, row: UserRow) -> str:
    cfg = request.app.state.settings
    access = create_access_token(
        user_id=row.user_id,
        username=row.username,
        display_name=row.display_name,
        role=row.role,
        secret_key=cfg.plugin_secret_key,
        expire_minutes=cfg.access_token_expire_minutes,
    )
    refresh = create_refresh_token(
        user_id=row.user_id,
        username=row.username,
        display_name=row.display_name,
        role=row.role,
        secret_key=cfg.plugin_secret_key,
        expire_days=cfg.refresh_token_expire_days,
    )
    response.set_cookie(
        key=REFRESH_COOKIE_NAME,
        value=refresh,
        httponly=True,
        samesite="lax",
        secure=bool(cfg.cookie_secure),
        max_age=cfg.refresh_token_expire_days * 86400,
        path="/",
    )
    response.delete_cookie(
        key=LOGGED_OUT_COOKIE_NAME,
        path="/",
        httponly=True,
        samesite="lax",
        secure=bool(cfg.cookie_secure),
    )
    return access


async def _load_user_groups(session: AsyncSession, user_id: str) -> list[dict[str, Any]]:
    rows = (
        await session.execute(
            select(UserGroupRow, GroupMemberRow.group_role)
            .join(GroupMemberRow, GroupMemberRow.group_id == UserGroupRow.group_id)
            .where(GroupMemberRow.user_id == user_id)
        )
    ).all()
    return [
        {
            "group_id": g.group_id,
            "name": g.name,
            "group_role": grole,
            "monthly_ai_quota_usd": g.monthly_ai_quota_usd,
        }
        for g, grole in rows
    ]


def _prefs_dto(user_id: str, row: UserPreferenceRow | None) -> dict[str, Any]:
    if row is None:
        return {
            "user_id": user_id,
            "keybindings_preset": "default",
            "keybindings": {},
            "editor_prefs": {
                "sidebar_expanded": False,
                "default_magnetic": True,
                "default_playback_rate": 1.0,
                "clip_editor_height": 320,
            },
        }
    return {
        "user_id": row.user_id,
        "keybindings_preset": row.keybindings_preset,
        "keybindings": dict(row.keybindings_json or {}),
        "editor_prefs": dict(row.editor_prefs_json or {}),
        "updated_at": row.updated_at.isoformat(),
    }


async def _ensure_group_member(
    session: AsyncSession, group_id: str, user_id: str, group_role: str = "member"
) -> None:
    existing = (
        await session.execute(
            select(GroupMemberRow).where(
                GroupMemberRow.group_id == group_id,
                GroupMemberRow.user_id == user_id,
            )
        )
    ).scalars().first()
    if existing is None:
        session.add(
            GroupMemberRow(
                group_id=group_id,
                user_id=user_id,
                group_role=group_role,
                created_at=_utc_now(),
            )
        )


@router.get("/status")
async def auth_status(
    request: Request,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    cfg = request.app.state.settings
    user_count = int((await session.execute(select(func.count(UserRow.user_id)))).scalar_one())
    return {
        "auth_mode": cfg.effective_auth_mode(),
        "needs_setup": user_count == 0,
        "oidc_enabled": bool(cfg.oidc_issuer_url.strip()),
        "oidc_issuer_url": cfg.oidc_issuer_url.strip() or None,
    }


@router.post("/setup-admin", status_code=status.HTTP_201_CREATED)
async def setup_initial_admin(
    payload: SetupAdminRequest,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    user_count = int((await session.execute(select(func.count(UserRow.user_id)))).scalar_one())
    if user_count > 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="管理员已初始化，请使用登录接口",
        )
    username = payload.username.strip().lower()
    row = UserRow(
        user_id=f"usr-{uuid.uuid4().hex[:10]}",
        username=username,
        display_name=payload.display_name.strip() or username,
        role="super_admin",
        password_hash=hash_password(payload.password),
        is_active=True,
        created_at=_utc_now(),
    )
    session.add(row)
    await session.flush()
    default_grp = await session.get(UserGroupRow, "grp-default")
    if default_grp is None:
        session.add(
            UserGroupRow(
                group_id="grp-default",
                name="默认制作组",
                description="系统默认部门/栏目组",
                created_at=_utc_now(),
            )
        )
        await session.flush()
    await _ensure_group_member(session, "grp-default", row.user_id, "lead")
    record_audit_log(
        session,
        user=AuthenticatedUser(row.user_id, row.username, row.display_name, row.role),
        action="auth.setup_admin",
        resource_type="user",
        resource_id=row.user_id,
        detail={"username": row.username},
    )
    await session.commit()
    await session.refresh(row)
    access = _set_auth_cookies(response, request, row)
    return {"access_token": access, "token_type": "bearer", "user": _user_dto(row)}


@router.post("/register", status_code=status.HTTP_201_CREATED)
async def register(
    payload: RegisterRequest,
    request: Request,
    response: Response,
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

    if payload.role in {"admin", "super_admin"} and not is_system_admin(current_user):
        admin_exists = (
            await session.execute(
                select(UserRow).where(UserRow.role.in_(["admin", "super_admin"]))
            )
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
        created_at=_utc_now(),
    )
    session.add(row)
    await session.flush()
    if await session.get(UserGroupRow, "grp-default") is not None:
        await _ensure_group_member(session, "grp-default", row.user_id, "member")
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
    access = _set_auth_cookies(response, request, row)
    return {"access_token": access, "token_type": "bearer", "user": _user_dto(row)}


@router.post("/login")
async def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    username = payload.username.strip().lower()
    row = (
        await session.execute(select(UserRow).where(UserRow.username == username))
    ).scalars().first()
    if row is None or not row.is_active or not verify_password(payload.password, row.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="用户名或密码错误",
        )
    record_audit_log(
        session,
        user=AuthenticatedUser(row.user_id, row.username, row.display_name, row.role),
        action="auth.login",
        resource_type="user",
        resource_id=row.user_id,
        detail={"username": row.username},
    )
    await session.commit()
    access = _set_auth_cookies(response, request, row)
    return {"access_token": access, "token_type": "bearer", "user": _user_dto(row)}


@router.post("/refresh")
async def refresh_session(
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    cookie_token = request.cookies.get(REFRESH_COOKIE_NAME)
    if not cookie_token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Refresh session missing")
    decoded = decode_refresh_token(cookie_token, request.app.state.settings.plugin_secret_key)
    row = await session.get(UserRow, decoded.user_id)
    if row is None or not row.is_active:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Account disabled or removed")
    access = _set_auth_cookies(response, request, row)
    return {"access_token": access, "token_type": "bearer", "user": _user_dto(row)}


@router.post("/logout")
async def logout(request: Request, response: Response) -> dict[str, Any]:
    cfg = request.app.state.settings
    response.delete_cookie(
        key=REFRESH_COOKIE_NAME,
        path="/",
        httponly=True,
        samesite="lax",
        secure=bool(cfg.cookie_secure),
    )
    response.set_cookie(
        key=LOGGED_OUT_COOKIE_NAME,
        value="1",
        httponly=True,
        samesite="lax",
        secure=bool(cfg.cookie_secure),
        max_age=cfg.refresh_token_expire_days * 86400,
        path="/",
    )
    return {"ok": True}


@router.post("/enter-single-user")
async def enter_single_user(
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    cfg = request.app.state.settings
    if cfg.effective_auth_mode() != "single_user":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="仅单人模式支持免密进入",
        )
    response.delete_cookie(
        key=LOGGED_OUT_COOKIE_NAME,
        path="/",
        httponly=True,
        samesite="lax",
        secure=bool(cfg.cookie_secure),
    )
    user = AuthenticatedUser(
        user_id="usr-admin-seed",
        username=cfg.default_admin_username.lower(),
        display_name="系统管理员",
        role="super_admin",
    )
    row = await session.get(UserRow, user.user_id)
    groups = await _load_user_groups(session, user.user_id)
    prefs = await session.get(UserPreferenceRow, user.user_id)
    base = (
        _user_dto(row)
        if row is not None
        else {
            "user_id": user.user_id,
            "username": user.username,
            "display_name": user.display_name,
            "role": user.role,
            "is_system_admin": True,
            "is_active": True,
        }
    )
    return {
        "ok": True,
        "user": {
            **base,
            "groups": groups,
            "preferences": _prefs_dto(user.user_id, prefs),
        },
    }


@router.get("/me")
async def get_me(
    request: Request,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    token = extract_bearer_token(request)
    cfg = request.app.state.settings
    user: AuthenticatedUser | None = None
    if token:
        user = decode_access_token(token, cfg.plugin_secret_key)
    elif request.cookies.get(REFRESH_COOKIE_NAME):
        user = decode_refresh_token(request.cookies[REFRESH_COOKIE_NAME], cfg.plugin_secret_key)
    elif (
        cfg.effective_auth_mode() == "single_user"
        and request.cookies.get(LOGGED_OUT_COOKIE_NAME) != "1"
    ):
        user = AuthenticatedUser(
            user_id="usr-admin-seed",
            username=cfg.default_admin_username.lower(),
            display_name="系统管理员",
            role="super_admin",
        )
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Authentication required")

    row = await session.get(UserRow, user.user_id)
    groups = await _load_user_groups(session, user.user_id)
    prefs = await session.get(UserPreferenceRow, user.user_id)
    base = (
        _user_dto(row)
        if row is not None
        else {
            "user_id": user.user_id,
            "username": user.username,
            "display_name": user.display_name,
            "role": user.role,
            "is_system_admin": is_system_admin(user),
            "is_active": True,
        }
    )
    return {
        **base,
        "groups": groups,
        "preferences": _prefs_dto(user.user_id, prefs),
    }


@router.get("/oidc/callback")
async def oidc_callback(request: Request) -> dict[str, Any]:
    cfg = request.app.state.settings
    if not cfg.oidc_issuer_url.strip():
        raise HTTPException(
            status_code=status.HTTP_501_NOT_IMPLEMENTED,
            detail="OIDC SSO 尚未配置，请设置环境变量 OIDC_ISSUER_URL / OIDC_CLIENT_ID / OIDC_CLIENT_SECRET",
        )
    raise HTTPException(
        status_code=status.HTTP_501_NOT_IMPLEMENTED,
        detail="OIDC 扩展口已预留，可按台内 Keycloak / 企微 / 钉钉协议接入换票逻辑",
    )


# ---------------------------------------------------------------------------
# Users Management (Admin)
# ---------------------------------------------------------------------------

@router.get("/users")
async def list_users(
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    rows = (await session.execute(select(UserRow).order_by(UserRow.created_at.asc()))).scalars().all()
    out: list[dict[str, Any]] = []
    for r in rows:
        dto = _user_dto(r)
        dto["groups"] = await _load_user_groups(session, r.user_id)
        out.append(dto)
    return out


@router.post("/users", status_code=status.HTTP_201_CREATED)
async def create_internal_user(
    payload: CreateUserRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(require_system_admin()),
) -> dict[str, Any]:
    username = payload.username.strip().lower()
    if payload.role not in USER_ROLES:
        raise HTTPException(status_code=400, detail=f"Invalid role '{payload.role}'")
    existing = (
        await session.execute(select(UserRow).where(UserRow.username == username))
    ).scalars().first()
    if existing is not None:
        raise HTTPException(status_code=409, detail=f"用户名 '{username}' 已存在")
    row = UserRow(
        user_id=f"usr-{uuid.uuid4().hex[:10]}",
        username=username,
        display_name=payload.display_name.strip(),
        role=payload.role,
        password_hash=hash_password(payload.password),
        is_active=True,
        created_at=_utc_now(),
    )
    session.add(row)
    await session.flush()
    gid = payload.group_id or "grp-default"
    if await session.get(UserGroupRow, gid) is not None:
        await _ensure_group_member(session, gid, row.user_id, "member")
    record_audit_log(
        session,
        user=current_user,
        action="user.create",
        resource_type="user",
        resource_id=row.user_id,
        detail={"username": row.username, "role": row.role, "group_id": gid},
    )
    await session.commit()
    await session.refresh(row)
    dto = _user_dto(row)
    dto["groups"] = await _load_user_groups(session, row.user_id)
    return dto


@router.patch("/users/{user_id}")
async def update_user(
    user_id: str,
    payload: UpdateUserRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(require_system_admin()),
) -> dict[str, Any]:
    row = await session.get(UserRow, user_id)
    if row is None:
        raise HTTPException(status_code=404, detail="User not found")
    if payload.display_name is not None:
        row.display_name = payload.display_name.strip()
    if payload.role is not None:
        if payload.role not in USER_ROLES:
            raise HTTPException(status_code=400, detail=f"Invalid role '{payload.role}'")
        row.role = payload.role
    if payload.is_active is not None:
        row.is_active = payload.is_active
    if payload.password:
        row.password_hash = hash_password(payload.password)
    session.add(row)
    record_audit_log(
        session,
        user=current_user,
        action="user.update",
        resource_type="user",
        resource_id=user_id,
        detail={"role": row.role, "is_active": row.is_active},
    )
    await session.commit()
    await session.refresh(row)
    return _user_dto(row)


# ---------------------------------------------------------------------------
# User Groups & Quotas
# ---------------------------------------------------------------------------

@router.get("/groups")
async def list_groups(
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(get_optional_user),
) -> list[dict[str, Any]]:
    rows = (await session.execute(select(UserGroupRow).order_by(UserGroupRow.created_at.asc()))).scalars().all()
    out: list[dict[str, Any]] = []
    for g in rows:
        members = (
            await session.execute(
                select(UserRow, GroupMemberRow.group_role)
                .join(GroupMemberRow, GroupMemberRow.user_id == UserRow.user_id)
                .where(GroupMemberRow.group_id == g.group_id)
            )
        ).all()
        out.append(
            {
                "group_id": g.group_id,
                "name": g.name,
                "description": g.description,
                "monthly_ai_quota_usd": g.monthly_ai_quota_usd,
                "monthly_tts_chars_limit": g.monthly_tts_chars_limit,
                "member_count": len(members),
                "members": [
                    {
                        "user_id": u.user_id,
                        "username": u.username,
                        "display_name": u.display_name,
                        "group_role": gr,
                    }
                    for u, gr in members
                ],
                "created_at": g.created_at.isoformat(),
            }
        )
    return out


@router.post("/groups", status_code=status.HTTP_201_CREATED)
async def create_group(
    payload: CreateGroupRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(require_system_admin()),
) -> dict[str, Any]:
    g = UserGroupRow(
        group_id=f"grp-{uuid.uuid4().hex[:10]}",
        name=payload.name.strip(),
        description=payload.description.strip(),
        monthly_ai_quota_usd=payload.monthly_ai_quota_usd,
        monthly_tts_chars_limit=payload.monthly_tts_chars_limit,
        created_at=_utc_now(),
    )
    session.add(g)
    record_audit_log(
        session,
        user=current_user,
        action="group.create",
        resource_type="group",
        resource_id=g.group_id,
        detail={"name": g.name, "monthly_ai_quota_usd": g.monthly_ai_quota_usd},
    )
    await session.commit()
    await session.refresh(g)
    return {
        "group_id": g.group_id,
        "name": g.name,
        "description": g.description,
        "monthly_ai_quota_usd": g.monthly_ai_quota_usd,
        "monthly_tts_chars_limit": g.monthly_tts_chars_limit,
        "member_count": 0,
        "members": [],
        "created_at": g.created_at.isoformat(),
    }


@router.patch("/groups/{group_id}")
async def update_group(
    group_id: str,
    payload: UpdateGroupRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(require_system_admin()),
) -> dict[str, Any]:
    g = await session.get(UserGroupRow, group_id)
    if g is None:
        raise HTTPException(status_code=404, detail="Group not found")
    data = payload.model_dump(exclude_unset=True)
    if "name" in data and data["name"] is not None:
        g.name = data["name"].strip()
    if "description" in data and data["description"] is not None:
        g.description = data["description"].strip()
    if "monthly_ai_quota_usd" in data:
        g.monthly_ai_quota_usd = data["monthly_ai_quota_usd"]
    if "monthly_tts_chars_limit" in data:
        g.monthly_tts_chars_limit = data["monthly_tts_chars_limit"]
    session.add(g)
    record_audit_log(
        session,
        user=current_user,
        action="group.update",
        resource_type="group",
        resource_id=group_id,
        detail=data,
    )
    await session.commit()
    await session.refresh(g)
    return {
        "group_id": g.group_id,
        "name": g.name,
        "description": g.description,
        "monthly_ai_quota_usd": g.monthly_ai_quota_usd,
        "monthly_tts_chars_limit": g.monthly_tts_chars_limit,
        "created_at": g.created_at.isoformat(),
    }


@router.delete("/groups/{group_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_group(
    group_id: str,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(require_system_admin()),
) -> Response:
    if group_id == "grp-default":
        raise HTTPException(status_code=400, detail="默认制作组不可删除")
    g = await session.get(UserGroupRow, group_id)
    if g is None:
        raise HTTPException(status_code=404, detail="Group not found")
    await session.delete(g)
    record_audit_log(
        session,
        user=current_user,
        action="group.delete",
        resource_type="group",
        resource_id=group_id,
    )
    await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/groups/{group_id}/members")
async def add_group_member(
    group_id: str,
    payload: GroupMemberRequest,
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(require_system_admin()),
) -> dict[str, Any]:
    if await session.get(UserGroupRow, group_id) is None:
        raise HTTPException(status_code=404, detail="Group not found")
    if await session.get(UserRow, payload.user_id) is None:
        raise HTTPException(status_code=404, detail="User not found")
    await _ensure_group_member(session, group_id, payload.user_id, payload.group_role)
    await session.commit()
    return {"ok": True, "group_id": group_id, "user_id": payload.user_id}


@router.delete("/groups/{group_id}/members/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_group_member(
    group_id: str,
    user_id: str,
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(require_system_admin()),
) -> Response:
    row = (
        await session.execute(
            select(GroupMemberRow).where(
                GroupMemberRow.group_id == group_id,
                GroupMemberRow.user_id == user_id,
            )
        )
    ).scalars().first()
    if row is not None:
        await session.delete(row)
        await session.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---------------------------------------------------------------------------
# Intranet One-Time Invite Links
# ---------------------------------------------------------------------------

def _invite_dto(inv: InviteTokenRow) -> dict[str, Any]:
    return {
        "token": inv.token,
        "group_id": inv.group_id,
        "system_role": inv.system_role,
        "project_id": inv.project_id,
        "project_role": inv.project_role,
        "created_by": inv.created_by,
        "expires_at": inv.expires_at.isoformat(),
        "used_by": inv.used_by,
        "used_at": inv.used_at.isoformat() if inv.used_at else None,
        "created_at": inv.created_at.isoformat(),
    }


@router.get("/invites")
async def list_invites(
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(require_system_admin()),
) -> list[dict[str, Any]]:
    rows = (
        await session.execute(select(InviteTokenRow).order_by(InviteTokenRow.created_at.desc()))
    ).scalars().all()
    return [_invite_dto(r) for r in rows]


@router.post("/invites", status_code=status.HTTP_201_CREATED)
async def create_invite(
    payload: CreateInviteRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(require_system_admin()),
) -> dict[str, Any]:
    if payload.system_role not in USER_ROLES:
        raise HTTPException(status_code=400, detail=f"Invalid system_role '{payload.system_role}'")
    if payload.project_role and payload.project_role not in PROJECT_ROLES:
        raise HTTPException(status_code=400, detail=f"Invalid project_role '{payload.project_role}'")
    inv = InviteTokenRow(
        token=secrets.token_urlsafe(18),
        group_id=payload.group_id or "grp-default",
        system_role=payload.system_role,
        project_id=payload.project_id,
        project_role=payload.project_role,
        created_by=current_user.user_id if current_user else "admin",
        expires_at=_utc_now() + timedelta(hours=payload.expires_hours),
        created_at=_utc_now(),
    )
    session.add(inv)
    record_audit_log(
        session,
        user=current_user,
        action="invite.create",
        resource_type="invite",
        resource_id=inv.token[:10],
        detail={"group_id": inv.group_id, "project_id": inv.project_id, "system_role": inv.system_role},
    )
    await session.commit()
    await session.refresh(inv)
    return _invite_dto(inv)


@router.get("/invites/{token}")
async def preview_invite(
    token: str,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    inv = await session.get(InviteTokenRow, token)
    if inv is None:
        raise HTTPException(status_code=404, detail="邀请链接不存在")
    exp = inv.expires_at
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=UTC)
    expired = exp < _utc_now()
    group_name = None
    if inv.group_id:
        g = await session.get(UserGroupRow, inv.group_id)
        group_name = g.name if g else None
    project_title = None
    if inv.project_id:
        p = await session.get(ProjectRow, inv.project_id)
        project_title = p.title if p else None
    return {
        **_invite_dto(inv),
        "expired": expired,
        "used": inv.used_by is not None,
        "group_name": group_name,
        "project_title": project_title,
    }


@router.post("/invites/{token}/accept", status_code=status.HTTP_201_CREATED)
async def accept_invite(
    token: str,
    payload: AcceptInviteRequest,
    request: Request,
    response: Response,
    session: AsyncSession = Depends(get_db_session),
) -> dict[str, Any]:
    inv = await session.get(InviteTokenRow, token)
    if inv is None:
        raise HTTPException(status_code=404, detail="邀请链接不存在")
    if inv.used_by is not None:
        raise HTTPException(status_code=409, detail="该邀请链接已被使用")
    exp = inv.expires_at
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=UTC)
    if exp < _utc_now():
        raise HTTPException(status_code=410, detail="邀请链接已过期")

    username = payload.username.strip().lower()
    if (await session.execute(select(UserRow).where(UserRow.username == username))).scalars().first():
        raise HTTPException(status_code=409, detail=f"用户名 '{username}' 已被占用")

    row = UserRow(
        user_id=f"usr-{uuid.uuid4().hex[:10]}",
        username=username,
        display_name=payload.display_name.strip(),
        role=inv.system_role,
        password_hash=hash_password(payload.password),
        is_active=True,
        created_at=_utc_now(),
    )
    session.add(row)
    await session.flush()

    if inv.group_id and await session.get(UserGroupRow, inv.group_id) is not None:
        await _ensure_group_member(session, inv.group_id, row.user_id, "member")
    if inv.project_id and await session.get(ProjectRow, inv.project_id) is not None:
        session.add(
            ProjectMemberRow(
                project_id=inv.project_id,
                user_id=row.user_id,
                project_role=inv.project_role or "editor",
                added_by=inv.created_by,
                created_at=_utc_now(),
            )
        )

    inv.used_by = row.user_id
    inv.used_at = _utc_now()
    session.add(inv)
    record_audit_log(
        session,
        user=AuthenticatedUser(row.user_id, row.username, row.display_name, row.role),
        action="invite.accept",
        resource_type="user",
        resource_id=row.user_id,
        detail={"group_id": inv.group_id, "project_id": inv.project_id},
    )
    await session.commit()
    await session.refresh(row)
    access = _set_auth_cookies(response, request, row)
    return {"access_token": access, "token_type": "bearer", "user": _user_dto(row)}


# ---------------------------------------------------------------------------
# Cloud-Roamed Personal Preferences & Keybindings
# ---------------------------------------------------------------------------

@router.get("/preferences")
async def get_my_preferences(
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    uid = current_user.user_id if current_user else "usr-admin-seed"
    row = await session.get(UserPreferenceRow, uid)
    return _prefs_dto(uid, row)


@router.put("/preferences")
async def update_my_preferences(
    payload: PreferencesUpdateRequest,
    session: AsyncSession = Depends(get_db_session),
    current_user: AuthenticatedUser | None = Depends(get_optional_user),
) -> dict[str, Any]:
    uid = current_user.user_id if current_user else "usr-admin-seed"
    row = await session.get(UserPreferenceRow, uid)
    now = _utc_now()
    if row is None:
        row = UserPreferenceRow(
            user_id=uid,
            keybindings_preset=payload.keybindings_preset,
            keybindings_json=dict(payload.keybindings),
            editor_prefs_json=dict(payload.editor_prefs),
            updated_at=now,
        )
    else:
        row.keybindings_preset = payload.keybindings_preset
        row.keybindings_json = dict(payload.keybindings)
        row.editor_prefs_json = dict(payload.editor_prefs)
        row.updated_at = now
    session.add(row)
    await session.commit()
    await session.refresh(row)
    return _prefs_dto(uid, row)


# ---------------------------------------------------------------------------
# Audit Logs
# ---------------------------------------------------------------------------

@router.get("/audit-logs")
async def list_audit_logs(
    limit: int = Query(default=50, ge=1, le=200),
    action: str | None = Query(default=None),
    session: AsyncSession = Depends(get_db_session),
    _user: AuthenticatedUser | None = Depends(require_roles("super_admin", "admin", "producer", "reviewer_3")),
) -> list[dict[str, Any]]:
    stmt = select(AuditLogRow)
    if action:
        stmt = stmt.where(AuditLogRow.action == action)
    stmt = stmt.order_by(AuditLogRow.created_at.desc()).limit(limit)
    rows = (await session.execute(stmt)).scalars().all()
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
