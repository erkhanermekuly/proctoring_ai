from collections.abc import Callable
from dataclasses import dataclass

from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from app import email_mfa
from app.config import get_settings
from app.db import get_db
from app.errors import api_error
from app.models import Organization, Role, User, UserStatus
from app.processing_policy import SERVER_ASSISTED, effective_profile
from app.security import TokenError, decode_token
from app.token_denylist import is_access_token_revoked

bearer = HTTPBearer(auto_error=False)
# Пока учётная запись не настроена (смена временного пароля, подключение MFA, эталон лица),
# доступны только эти разделы API: вход/выход/профиль и собственная учётная запись.
ACCOUNT_SETUP_PREFIXES = ("/auth/", "/account/")
PASSWORD_CHANGE_REQUIRED = "PASSWORD_CHANGE_REQUIRED"  # noqa: S105 - код ошибки
MFA_ENROLLMENT_REQUIRED = "MFA_ENROLLMENT_REQUIRED"
FACE_ENROLLMENT_REQUIRED = "FACE_ENROLLMENT_REQUIRED"


def _role_codes(raw: str) -> frozenset[str]:
    return frozenset(item.strip().upper() for item in raw.split(",") if item.strip())


def mfa_required_role_codes(profile: str | None = None) -> frozenset[str]:
    """Roles with mandatory MFA. LOCAL_ONLY and HYBRID_IDENTITY add students: the university
    account with MFA replaces the reference photo upload at first login (it proves access to the
    account, not the person)."""
    settings = get_settings()
    roles = _role_codes(settings.mfa_required_roles)
    return roles | {"STUDENT"} if _local_only(profile) else roles


def face_required_role_codes(profile: str | None = None) -> frozenset[str]:
    """Roles that must upload a reference photo at first login; nobody under a local profile
    (the HYBRID_IDENTITY reference comes from an approved source, not from self-capture)."""
    if _local_only(profile):
        return frozenset()
    return _role_codes(get_settings().face_enrollment_required_roles)


def _local_only(profile: str | None) -> bool:
    """``profile`` is the organization's effective profile; None — the deployment's."""
    return (profile or get_settings().processing_profile) != SERVER_ASSISTED


@dataclass(frozen=True)
class Principal:
    user: User
    organization_id: str
    permissions: frozenset[str]
    must_change_password: bool = False
    mfa_required: bool = False
    mfa_enabled: bool = False
    email_verified: bool = False
    face_required: bool = False
    face_enrolled: bool = False
    # Effective processing profile of the user's organization (app.processing_policy).
    processing_profile: str = SERVER_ASSISTED

    @property
    def setup_required(self) -> str | None:
        """Код незавершённой настройки учётной записи или None."""
        if self.must_change_password:
            return PASSWORD_CHANGE_REQUIRED
        if self.mfa_required and not self.mfa_enabled:
            return MFA_ENROLLMENT_REQUIRED
        if self.face_required and not self.face_enrolled:
            return FACE_ENROLLMENT_REQUIRED
        return None


def unauthorized() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid authentication credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )


def account_setup_error(code: str) -> HTTPException:
    messages = {
        PASSWORD_CHANGE_REQUIRED: "Change the temporary password before using the platform",
        MFA_ENROLLMENT_REQUIRED: "Enable two-factor authentication before using the platform",
        FACE_ENROLLMENT_REQUIRED: "Take the reference face photo before using the platform",
    }
    return api_error(status.HTTP_403_FORBIDDEN, code, messages.get(code, code))


def user_requires_mfa(user: User, profile: str | None = None) -> bool:
    required = mfa_required_role_codes(profile)
    return any(role.code in required for role in user.roles)


def user_requires_face(user: User, profile: str | None = None) -> bool:
    required = face_required_role_codes(profile)
    return any(role.code in required for role in user.roles)


def account_setup_code(
    user: User, *, email_verified: bool = False, profile: str | None = None
) -> str | None:
    """Код незавершённой настройки учётной записи пользователя или None.

    ``profile`` — профиль обработки организации: он действует уже при первом входе."""
    if user.must_change_password:
        return PASSWORD_CHANGE_REQUIRED
    if not email_verified and user.mfa_enabled_at is None and user_requires_mfa(user, profile):
        return MFA_ENROLLMENT_REQUIRED
    if user.face_enrolled_at is None and user_requires_face(user, profile):
        return FACE_ENROLLMENT_REQUIRED
    return None


async def load_principal_from_claims(
    db: AsyncSession, claims: dict, *, enforce_account_setup: bool = True
) -> Principal | None:
    """Единая проверка пользователя по claims access-токена (HTTP и WebSocket).

    Один SQL-запрос: пользователь, активность организации, роли и права (JOIN вместо трёх
    запросов selectin). По умолчанию (WebSocket) учётная запись с незавершённой настройкой
    (временный пароль, обязательная MFA, эталон лица) не проходит: такие пользователи работают
    только с /auth/* и /account/*; HTTP-зависимость проверяет путь сама и отвечает кодом ошибки.
    """
    result = await db.execute(
        select(User, Organization.is_active, Organization.controls)
        .join(Organization, Organization.id == User.organization_id)
        .options(joinedload(User.roles).joinedload(Role.permissions))
        .where(User.id == claims.get("sub"))
    )
    row = result.unique().first()
    if row is None:
        return None
    user, organization_active, controls = row
    profile = effective_profile(controls)
    if (
        not organization_active
        or user.status != UserStatus.ACTIVE
        or user.organization_id != claims.get("org")
        or user.token_version != claims.get("ver")
    ):
        return None
    email_verified = claims.get("email_verified") is True
    if email_mfa.eligible(user) and not email_verified:
        return None
    permissions = frozenset(
        permission.code for role in user.roles for permission in role.permissions
    )
    principal = Principal(
        user=user,
        organization_id=user.organization_id,
        permissions=permissions,
        must_change_password=bool(user.must_change_password),
        mfa_required=user_requires_mfa(user, profile),
        mfa_enabled=user.mfa_enabled_at is not None or email_verified,
        email_verified=email_verified,
        face_required=user_requires_face(user, profile),
        face_enrolled=user.face_enrolled_at is not None,
        processing_profile=profile,
    )
    if enforce_account_setup and principal.setup_required is not None:
        return None
    return principal


def is_account_setup_path(request: Request) -> bool:
    prefix = get_settings().api_prefix
    path = request.url.path
    return any(path.startswith(prefix + allowed) for allowed in ACCOUNT_SETUP_PREFIXES)


async def current_principal(
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    db: AsyncSession = Depends(get_db),
) -> Principal:
    if credentials is None:
        raise unauthorized()
    try:
        payload = decode_token(credentials.credentials, "access")
    except TokenError as exc:
        raise unauthorized() from exc
    if await is_access_token_revoked(str(payload.get("jti", ""))):
        raise unauthorized()
    principal = await load_principal_from_claims(db, payload, enforce_account_setup=False)
    if principal is None:
        raise unauthorized()
    setup = principal.setup_required
    if setup is not None and not is_account_setup_path(request):
        raise account_setup_error(setup)
    return principal


def require_permission(*permissions: str) -> Callable[..., Principal]:
    """Требует хотя бы одно из перечисленных разрешений."""

    async def permission_dependency(
        principal: Principal = Depends(current_principal),
    ) -> Principal:
        if not any(permission in principal.permissions for permission in permissions):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden")
        return principal

    return permission_dependency
