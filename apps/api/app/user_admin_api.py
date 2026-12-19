"""Действия администратора над учётной записью: изменение, роли, блокировка, сброс пароля
и MFA. Все изменения прав сериализуются блокировкой строки организации: последний
активный администратор не может быть отключён или лишён роли даже при гонке двух запросов.
"""

from fastapi import APIRouter, Depends, Request, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.accounts import (
    ADMINISTRATOR_ROLE,
    end_all_sessions,
    ensure_not_last_administrator,
    groups_by_user,
    lock_organization,
    roles_for_codes,
    user_response,
)
from app.audit import add_audit_log
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.models import User, UserStatus
from app.processing_policy import organization_profile
from app.schemas import UserResponse, UserRoleUpdateRequest
from app.schemas_accounts import TemporaryPasswordResponse, UserUpdateRequest
from app.security import (
    generate_temporary_password,
    hash_password_async,
    temporary_password_deadline,
)

router = APIRouter()


async def load_target(db: AsyncSession, organization_id: str, user_id: str) -> User:
    user = await db.scalar(
        select(User)
        .options(selectinload(User.roles))
        .where(User.id == user_id, User.organization_id == organization_id)
        .execution_options(populate_existing=True)
    )
    if user is None:
        raise api_error(status.HTTP_404_NOT_FOUND, "USER_NOT_FOUND", "User not found")
    return user


def forbid_self(principal_user_id: str, target_id: str, code: str) -> None:
    if principal_user_id == target_id:
        raise api_error(status.HTTP_409_CONFLICT, code, "This action is not allowed on yourself")


async def detailed_response(db: AsyncSession, user: User) -> UserResponse:
    groups = await groups_by_user(db, [user.id])
    return user_response(
        user,
        groups=groups[user.id],
        profile=await organization_profile(db, user.organization_id),
    )


async def apply_roles(
    db: AsyncSession, organization_id: str, user: User, codes: list[str]
) -> tuple[list[str], list[str]]:
    roles = await roles_for_codes(db, organization_id, codes)
    old_roles = sorted(role.code for role in user.roles)
    new_roles = sorted(role.code for role in roles)
    losing_admin = ADMINISTRATOR_ROLE in old_roles and ADMINISTRATOR_ROLE not in new_roles
    await ensure_not_last_administrator(db, organization_id, user, losing_admin=losing_admin)
    user.roles = roles
    # Права входят в токен косвенно (по token_version): старые access-токены недействительны.
    user.token_version = int(user.token_version or 0) + 1
    return old_roles, new_roles


@router.put("/users/{user_id}/roles", response_model=UserResponse)
async def update_user_roles(
    user_id: str,
    payload: UserRoleUpdateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("users.roles.manage")),
    db: AsyncSession = Depends(get_db),
) -> UserResponse:
    actor_id, organization_id = principal.user.id, principal.organization_id
    await lock_organization(db, organization_id)
    user = await load_target(db, organization_id, user_id)
    old_roles, new_roles = await apply_roles(db, organization_id, user, payload.role_codes)
    add_audit_log(
        db,
        request=request,
        action="user.roles_updated",
        object_type="user",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=user.id,
        old_values={"roles": old_roles},
        new_values={"roles": new_roles},
    )
    await db.commit()
    return await detailed_response(db, user)


@router.patch("/users/{user_id}", response_model=UserResponse)
async def update_user(
    user_id: str,
    payload: UserUpdateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("users.manage", "users.roles.manage")),
    db: AsyncSession = Depends(get_db),
) -> UserResponse:
    """ФИО и e-mail — ``users.manage``; роли — ``users.roles.manage``."""
    actor_id, organization_id = principal.user.id, principal.organization_id
    changes_profile = payload.full_name is not None or payload.email is not None
    if changes_profile and "users.manage" not in principal.permissions:
        raise api_error(status.HTTP_403_FORBIDDEN, "FORBIDDEN", "users.manage is required")
    if payload.role_codes is not None and "users.roles.manage" not in principal.permissions:
        raise api_error(status.HTTP_403_FORBIDDEN, "FORBIDDEN", "users.roles.manage is required")
    await lock_organization(db, organization_id)
    user = await load_target(db, organization_id, user_id)
    if (
        get_settings().is_development
        and payload.email is not None
        and str(payload.email).lower() != user.email
        and (
            any(r.code == ADMINISTRATOR_ROLE for r in user.roles)
            or ADMINISTRATOR_ROLE in (payload.role_codes or [])
        )
    ):
        raise api_error(
            403, "EMAIL_CONFIRMATION_REQUIRED", "Change administrator email in settings"
        )
    old_values: dict[str, object] = {}
    new_values: dict[str, object] = {}
    # Роли — первыми: их проверка выполняет запросы (autoflush), а конфликт e-mail должен
    # проявиться только в явном flush ниже.
    if payload.role_codes is not None:
        old_roles, new_roles = await apply_roles(db, organization_id, user, payload.role_codes)
        if old_roles != new_roles:
            old_values["roles"], new_values["roles"] = old_roles, new_roles
    full_name = " ".join(payload.full_name.split()) if payload.full_name is not None else None
    if full_name is not None and full_name != user.full_name:
        old_values["full_name"], new_values["full_name"] = user.full_name, full_name
        user.full_name = full_name
    if payload.email is not None and str(payload.email).lower() != user.email:
        old_values["email"], new_values["email"] = user.email, str(payload.email).lower()
        user.email = str(payload.email).lower()
    target_id = user.id
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise api_error(status.HTTP_409_CONFLICT, "USER_EXISTS", "E-mail is already used") from exc
    if new_values:
        add_audit_log(
            db,
            request=request,
            action="user.updated",
            object_type="user",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=target_id,
            old_values=old_values,
            new_values=new_values,
        )
    await db.commit()
    return await detailed_response(db, user)


async def set_status(
    user_id: str, new_status: str, request: Request, principal: Principal, db: AsyncSession
) -> UserResponse:
    actor_id, organization_id = principal.user.id, principal.organization_id
    if new_status == UserStatus.DISABLED:
        forbid_self(actor_id, user_id, "CANNOT_DISABLE_SELF")
    await lock_organization(db, organization_id)
    user = await load_target(db, organization_id, user_id)
    if user.status == new_status:
        return await detailed_response(db, user)
    old_status = user.status
    if new_status == UserStatus.DISABLED:
        await ensure_not_last_administrator(db, organization_id, user, losing_admin=True)
        await end_all_sessions(db, user)
    user.status = new_status
    add_audit_log(
        db,
        request=request,
        action="user.disabled" if new_status == UserStatus.DISABLED else "user.enabled",
        object_type="user",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=user.id,
        old_values={"status": old_status},
        new_values={"status": new_status},
    )
    await db.commit()
    return await detailed_response(db, user)


@router.post("/users/{user_id}/disable", response_model=UserResponse)
async def disable_user(
    user_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("users.manage")),
    db: AsyncSession = Depends(get_db),
) -> UserResponse:
    """Блокировка: вход и все текущие сеансы пользователя прекращаются сразу."""
    return await set_status(user_id, UserStatus.DISABLED, request, principal, db)


@router.post("/users/{user_id}/enable", response_model=UserResponse)
async def enable_user(
    user_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("users.manage")),
    db: AsyncSession = Depends(get_db),
) -> UserResponse:
    return await set_status(user_id, UserStatus.ACTIVE, request, principal, db)


@router.post("/users/{user_id}/password-reset", response_model=TemporaryPasswordResponse)
async def reset_password(
    user_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("users.manage")),
    db: AsyncSession = Depends(get_db),
) -> TemporaryPasswordResponse:
    """Временный пароль показывается один раз; при входе пользователь обязан его сменить."""
    actor_id, organization_id = principal.user.id, principal.organization_id
    forbid_self(actor_id, user_id, "CANNOT_RESET_SELF")
    temporary = generate_temporary_password()
    encoded = await hash_password_async(temporary)
    user = await load_target(db, organization_id, user_id)
    user.password_hash = encoded
    user.must_change_password = True
    user.temporary_password_expires_at = temporary_password_deadline()
    await end_all_sessions(db, user)
    add_audit_log(
        db,
        request=request,
        action="user.password_reset",
        object_type="user",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=user.id,
        new_values={"must_change_password": True},
    )
    target_id, expires_at = user.id, user.temporary_password_expires_at
    await db.commit()
    return TemporaryPasswordResponse(
        user_id=target_id, temporary_password=temporary, expires_at=expires_at
    )


@router.post("/users/{user_id}/mfa-reset", response_model=UserResponse)
async def reset_mfa(
    user_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("users.manage")),
    db: AsyncSession = Depends(get_db),
) -> UserResponse:
    """Потерянный телефон: MFA снимается, сеансы завершаются, при входе — новое подключение."""
    actor_id, organization_id = principal.user.id, principal.organization_id
    forbid_self(actor_id, user_id, "CANNOT_RESET_SELF")
    user = await load_target(db, organization_id, user_id)
    had_mfa = user.mfa_enabled_at is not None
    user.mfa_secret_encrypted = None
    user.mfa_recovery_codes = None
    user.mfa_enabled_at = None
    await end_all_sessions(db, user)
    add_audit_log(
        db,
        request=request,
        action="user.mfa_reset",
        object_type="user",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=user.id,
        old_values={"mfa_enabled": had_mfa},
        new_values={"mfa_enabled": False},
    )
    await db.commit()
    return await detailed_response(db, user)
