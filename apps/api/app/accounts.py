"""Общие операции домена «учётные записи»: выпуск сеанса и cookie, отзыв сеансов,
представление пользователя, защита последнего администратора."""

from collections.abc import Iterable
from datetime import datetime
from typing import Any

from fastapi import Request, Response, status
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.config import get_settings
from app.dependencies import account_setup_code, user_requires_face, user_requires_mfa
from app.errors import api_error
from app.models import (
    Group,
    Organization,
    RefreshToken,
    Role,
    User,
    UserGroup,
    UserRole,
    UserStatus,
)
from app.processing_policy import organization_profile
from app.schemas import RoleResponse, TokenResponse, UserGroupRef, UserResponse
from app.security import TokenPair, create_token_pair, token_hash
from app.timeutils import utc_now

ADMINISTRATOR_ROLE = "ADMINISTRATOR"
# Не-HttpOnly маркер без секрета: SPA видит, что refresh-cookie есть, и не делает заведомо
# неудачный /auth/refresh (401) при каждом открытии страницы анонимом.
SESSION_MARKER_COOKIE = "proctoring_session"


# --- cookie и выпуск токенов -------------------------------------------------------------------


def set_session_cookies(response: Response, pair: TokenPair) -> None:
    settings = get_settings()
    max_age = settings.refresh_token_days * 24 * 3600
    response.set_cookie(
        key=settings.refresh_cookie_name,
        value=pair.refresh_token,
        max_age=max_age,
        path=f"{settings.api_prefix}/auth",
        secure=settings.cookie_secure_effective,
        httponly=True,
        samesite="strict",
    )
    response.set_cookie(
        key=SESSION_MARKER_COOKIE,
        value="1",
        max_age=max_age,
        path="/",
        secure=settings.cookie_secure_effective,
        httponly=False,
        samesite="strict",
    )


def clear_session_cookies(response: Response) -> None:
    settings = get_settings()
    response.delete_cookie(
        key=settings.refresh_cookie_name,
        path=f"{settings.api_prefix}/auth",
        secure=settings.cookie_secure_effective,
        httponly=True,
        samesite="strict",
    )
    response.delete_cookie(
        key=SESSION_MARKER_COOKIE,
        path="/",
        secure=settings.cookie_secure_effective,
        httponly=False,
        samesite="strict",
    )


def token_response(
    pair: TokenPair,
    user: User | None = None,
    *,
    email_verified: bool = False,
    profile: str | None = None,
) -> TokenResponse:
    return TokenResponse(
        access_token=pair.access_token,
        expires_in=pair.access_expires_in,
        setup_required=account_setup_code(user, email_verified=email_verified, profile=profile)
        if user is not None
        else None,
        access_expires_at=pair.access_expires_at,
        refresh_expires_at=pair.refresh_expires_at,
    )


def persist_pair(db: AsyncSession, user_id: str, pair: TokenPair) -> None:
    db.add(
        RefreshToken(
            id=pair.refresh_jti,
            user_id=user_id,
            family_id=pair.family_id,
            token_hash=token_hash(pair.refresh_token),
            expires_at=pair.refresh_expires_at,
        )
    )


async def start_session(
    db: AsyncSession,
    response: Response,
    user: User,
    request: Request | None,
    *,
    email_verified: bool = False,
    action: str = "auth.login_succeeded",
    audit_values: dict[str, Any] | None = None,
) -> TokenResponse:
    """Новая семья refresh-токенов + cookie + аудит + last_login_at; фиксирует транзакцию."""
    user_id, organization_id = user.id, user.organization_id
    pair = create_token_pair(
        user_id=user_id,
        organization_id=organization_id,
        token_version=user.token_version,
        email_verified=email_verified,
    )
    persist_pair(db, user_id, pair)
    user.last_login_at = utc_now()
    add_audit_log(
        db,
        request=request,
        action=action,
        object_type="user",
        organization_id=organization_id,
        actor_id=user_id,
        object_id=user_id,
        new_values=audit_values,
    )
    await db.commit()
    set_session_cookies(response, pair)
    return token_response(
        pair,
        user,
        email_verified=email_verified,
        profile=await organization_profile(db, organization_id),
    )


async def revoke_refresh_tokens(
    db: AsyncSession, user_id: str, *, except_family: str | None = None
) -> None:
    """Отзывает все семьи refresh-токенов пользователя (кроме указанной)."""
    statement = update(RefreshToken).where(
        RefreshToken.user_id == user_id, RefreshToken.revoked_at.is_(None)
    )
    if except_family is not None:
        statement = statement.where(RefreshToken.family_id != except_family)
    await db.execute(statement.values(revoked_at=utc_now()))


async def end_all_sessions(db: AsyncSession, user: User) -> None:
    """Все access-токены (token_version) и refresh-семьи пользователя недействительны."""
    user.token_version = int(user.token_version or 0) + 1
    await revoke_refresh_tokens(db, user.id)


# --- представление пользователя ---------------------------------------------------------------


async def groups_by_user(
    db: AsyncSession, user_ids: Iterable[str]
) -> dict[str, list[UserGroupRef]]:
    ids = list(dict.fromkeys(user_ids))
    result: dict[str, list[UserGroupRef]] = {user_id: [] for user_id in ids}
    if not ids:
        return result
    rows = await db.execute(
        select(UserGroup.user_id, Group.id, Group.name)
        .join(Group, Group.id == UserGroup.group_id)
        .where(UserGroup.user_id.in_(ids))
        .order_by(Group.name)
    )
    for user_id, group_id, name in rows:
        result[user_id].append(UserGroupRef(id=group_id, name=name))
    return result


def relaxed_dev_password(user: User) -> bool:
    cfg = get_settings()
    return (
        cfg.is_development
        and bool(cfg.dev_admin_user_id)
        and user.id == cfg.dev_admin_user_id
        and {role.code for role in user.roles} == {ADMINISTRATOR_ROLE}
    )


def user_response(
    user: User,
    *,
    groups: list[UserGroupRef] | None = None,
    permissions: Iterable[str] = (),
    detailed: bool = True,
    profile: str | None = None,
) -> UserResponse:
    """``detailed=False`` — сокращённое представление для читателей без users.manage.

    ``profile`` — профиль обработки организации (от него зависят обязательные MFA и эталон)."""
    response = UserResponse(
        id=user.id,
        organization_id=user.organization_id,
        email=user.email,
        full_name=user.full_name,
        status=user.status,
        roles=[RoleResponse.model_validate(role) for role in user.roles],
        permissions=sorted(permissions),
        created_at=user.created_at,
    )
    if detailed:
        response.must_change_password = bool(user.must_change_password)
        response.temporary_password_expires_at = user.temporary_password_expires_at
        response.mfa_enabled = user.mfa_enabled_at is not None
        response.mfa_required = user_requires_mfa(user, profile)
        response.face_enrolled = user.face_enrolled_at is not None
        response.face_required = user_requires_face(user, profile)
        response.groups = groups or []
        response.last_login_at = user.last_login_at
    return response


# --- роли и группы по идентификаторам ---------------------------------------------------------


async def roles_for_codes(db: AsyncSession, organization_id: str, codes: list[str]) -> list[Role]:
    unique_codes = {code.upper() for code in codes}
    roles = list(
        await db.scalars(
            select(Role).where(
                Role.organization_id == organization_id,
                Role.code.in_(unique_codes),
            )
        )
    )
    if len(roles) != len(unique_codes):
        raise api_error(status.HTTP_422_UNPROCESSABLE_CONTENT, "ROLE_UNKNOWN", "Unknown role")
    return roles


async def groups_for_ids(db: AsyncSession, organization_id: str, group_ids: list[str]) -> list[str]:
    unique = list(dict.fromkeys(group_ids))
    if not unique:
        return []
    found = set(
        await db.scalars(
            select(Group.id).where(Group.organization_id == organization_id, Group.id.in_(unique))
        )
    )
    if len(found) != len(unique):
        raise api_error(status.HTTP_422_UNPROCESSABLE_CONTENT, "GROUP_NOT_FOUND", "Unknown group")
    return unique


# --- защита последнего администратора ------------------------------------------------------------


async def lock_organization(db: AsyncSession, organization_id: str) -> None:
    """Сериализует изменения прав внутри организации одной блокировкой строки (без дедлоков)."""
    await db.execute(
        select(Organization.id).where(Organization.id == organization_id).with_for_update()
    )


async def other_active_administrators(db: AsyncSession, organization_id: str, user_id: str) -> int:
    count = await db.scalar(
        select(func.count(func.distinct(User.id)))
        .join(UserRole, UserRole.user_id == User.id)
        .join(Role, Role.id == UserRole.role_id)
        .where(
            User.organization_id == organization_id,
            User.id != user_id,
            User.status == UserStatus.ACTIVE,
            Role.code == ADMINISTRATOR_ROLE,
        )
    )
    return int(count or 0)


async def ensure_not_last_administrator(
    db: AsyncSession, organization_id: str, user: User, *, losing_admin: bool
) -> None:
    """409 LAST_ADMINISTRATOR, если действие оставит организацию без активного администратора.

    Вызывать после ``lock_organization`` в той же транзакции.
    """
    is_admin = user.status == UserStatus.ACTIVE and any(
        role.code == ADMINISTRATOR_ROLE for role in user.roles
    )
    if not (is_admin and losing_admin):
        return
    if await other_active_administrators(db, organization_id, user.id) == 0:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "LAST_ADMINISTRATOR",
            "The organization must keep at least one active administrator",
        )


def iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None
