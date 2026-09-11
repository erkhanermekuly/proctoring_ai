"""Зависимости FastAPI: БД, текущий пользователь, RBAC (backend — граница доверия, ТЗ §4)."""

from __future__ import annotations

from dataclasses import dataclass, field

from fastapi import Depends, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..core.config import settings
from ..core.db import get_db
from ..core.errors import Forbidden, Unauthorized
from ..core.middleware import client_ip
from ..core.rbac import ADMIN_ROLES, Perm, permissions_for_roles
from ..core.security import decode_token
from ..models.auth import User, UserRole

bearer = HTTPBearer(auto_error=False)

# permissions, требующие подтверждённого MFA у административных ролей (ТЗ §22)
MFA_PROTECTED: frozenset[str] = frozenset(
    {
        Perm.USERS_WRITE, Perm.ROLES_MANAGE, Perm.GROUPS_MANAGE, Perm.ORGS_MANAGE, Perm.POLICIES_MANAGE, Perm.AI_MANAGE,
        Perm.SETTINGS_MANAGE, Perm.INTEGRATIONS_MANAGE, Perm.RETENTION_MANAGE, Perm.LOCALIZATION_MANAGE, Perm.AUDIT_READ,
        Perm.RESULTS_OVERRIDE, Perm.TENANTS_MANAGE, Perm.BRANDING_MANAGE, Perm.BIOMETRICS_READ, Perm.BIOMETRICS_MANAGE,
    }
)


@dataclass
class CurrentUser:
    id: str
    organization_id: str
    email: str
    full_name: str
    roles: list[str]
    permissions: set[str] = field(default_factory=set)
    mfa_passed: bool = False
    locale: str = "ru"
    user: User | None = None
    ip: str | None = None
    user_agent: str | None = None
    token_jti: str | None = None

    def has(self, *perms: str) -> bool:
        return all(str(p) in self.permissions for p in perms)

    def has_any(self, *perms: str) -> bool:
        return any(str(p) in self.permissions for p in perms)

    def is_admin(self) -> bool:
        return bool(set(self.roles) & ADMIN_ROLES)

    @property
    def primary_role(self) -> str | None:
        for r in ("super_admin", "admin", "committee", "proctor", "teacher", "student"):
            if r in self.roles:
                return r
        return self.roles[0] if self.roles else None


async def load_user(db: AsyncSession, user_id: str) -> User | None:
    res = await db.execute(
        select(User).options(selectinload(User.roles).selectinload(UserRole.role)).where(User.id == user_id)
    )
    return res.scalar_one_or_none()


def build_current_user(user: User, *, mfa_passed: bool, request: Request | None = None, jti: str | None = None) -> CurrentUser:
    roles = user.role_codes
    return CurrentUser(
        id=user.id,
        organization_id=user.organization_id,
        email=user.email,
        full_name=user.full_name,
        roles=roles,
        permissions=permissions_for_roles(roles),
        mfa_passed=mfa_passed,
        locale=user.locale or "ru",
        user=user,
        ip=client_ip(request) if request else None,
        user_agent=request.headers.get("user-agent") if request else None,
        token_jti=jti,
    )


async def get_current_user(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    db: AsyncSession = Depends(get_db, scope="function"),
) -> CurrentUser:
    if credentials is None or not credentials.credentials:
        raise Unauthorized("Требуется аутентификация", code="unauthorized")
    payload = decode_token(credentials.credentials, "access")
    user = await load_user(db, str(payload.get("sub")))
    if user is None or not user.is_active:
        raise Unauthorized("Пользователь не найден или деактивирован", code="user_inactive")
    if user.organization_id != payload.get("org"):
        # сервер не доверяет tenant_id из клиента/токена, если он расходится с БД (ТЗ §4)
        raise Unauthorized("Несоответствие организации", code="token_invalid")
    cu = build_current_user(user, mfa_passed=bool(payload.get("mfa")), request=request, jti=payload.get("jti"))
    request.state.user_id = cu.id
    request.state.organization_id = cu.organization_id
    return cu


async def get_optional_user(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    db: AsyncSession = Depends(get_db, scope="function"),
) -> CurrentUser | None:
    if credentials is None or not credentials.credentials:
        return None
    try:
        return await get_current_user(request, credentials, db)
    except Unauthorized:
        return None


def require(*perms: str, any_of: bool = False):  # noqa: ANN201
    """Фабрика зависимости: проверяет permissions и MFA для административных операций."""

    needed = [str(p) for p in perms]

    async def _dep(user: CurrentUser = Depends(get_current_user)) -> CurrentUser:
        ok = user.has_any(*needed) if any_of else user.has(*needed)
        if not ok:
            raise Forbidden("Недостаточно прав", code="forbidden", details={"required": needed})
        if settings.mfa_required_for_admin and user.is_admin() and not user.mfa_passed and any(p in MFA_PROTECTED for p in needed):
            raise Forbidden("Требуется подтверждение MFA для административной операции", code="mfa_required")
        return user

    return _dep


def require_roles(*roles: str):  # noqa: ANN201
    async def _dep(user: CurrentUser = Depends(get_current_user)) -> CurrentUser:
        if not set(roles) & set(user.roles):
            raise Forbidden("Недостаточно прав", code="forbidden", details={"required_roles": list(roles)})
        return user

    return _dep


def ensure_same_org(user: CurrentUser, organization_id: str | None) -> None:
    """Все объектные запросы ограничены организацией пользователя (кроме super_admin в SaaS)."""
    if organization_id is None:
        return
    if user.organization_id != organization_id and "super_admin" not in user.roles:
        raise Forbidden("Объект принадлежит другой организации", code="cross_tenant")


DB = Depends(get_db, scope="function")
