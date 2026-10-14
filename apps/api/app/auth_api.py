"""Вход, второй фактор (TOTP), обновление и отзыв токенов, профиль текущего пользователя.

Refresh-токен передаётся только в HttpOnly cookie (в JSON его нет — XSS не получает
долгоживущий секрет). Тело ``{refresh_token}`` по-прежнему принимается от API-клиентов,
но новый токен они получают тоже только в Set-Cookie.
"""

import hashlib
import logging
import math

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.accounts import (
    clear_session_cookies,
    groups_by_user,
    persist_pair,
    set_session_cookies,
    start_session,
    token_response,
    user_response,
)
from app.audit import add_audit_log
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, current_principal
from app.errors import api_error
from app.mfa import consume_code
from app.models import Organization, RefreshToken, User, UserStatus
from app.rate_limit import RateLimiter, get_rate_limiter, rate_limited_error
from app.schemas import LoginRequest, RefreshRequest, TokenResponse, UserResponse
from app.schemas_accounts import MfaChallengeResponse, MfaVerifyRequest
from app.security import (
    MFA_TOKEN_SECONDS,
    TokenError,
    create_mfa_challenge,
    create_token_pair,
    decode_token,
    temporary_password_expired,
    token_hash,
    verify_password_async,
)
from app.timeutils import utc_now
from app.token_denylist import is_jti_revoked, revoke_access_token, revoke_jti

router = APIRouter(prefix="/auth", tags=["auth"])
logger = logging.getLogger(__name__)
CSRF_HEADER = "x-requested-with"
MFA_ATTEMPTS_PER_TOKEN = 5


def client_ip(request: Request) -> str:
    # uvicorn запускается с --proxy-headers и доверенным адресом шлюза, поэтому
    # request.client.host уже содержит адрес студента, а не адрес прокси.
    return request.client.host if request.client else "unknown"


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def login_ip_key(request: Request) -> str:
    return "login:ip:" + _digest(client_ip(request))


def login_account_key(organization_slug: str, email: str) -> str:
    return "login:account:" + _digest(f"{organization_slug}:{email}")


async def enforce_login_rate_limit(
    request: Request, limiter: RateLimiter, organization_slug: str, email: str
) -> None:
    """Учётная запись: все попытки (перебор пароля). IP: только неудачные попытки
    (учитываются после проверки пароля) — кампус за NAT не блокируется успешными входами."""
    settings = get_settings()
    by_ip = await limiter.peek(login_ip_key(request), settings.login_ip_rate_limit_per_minute)
    by_account = await limiter.consume(
        login_account_key(organization_slug, email), settings.login_rate_limit_per_minute, 60
    )
    if by_ip.limited or by_account.limited:
        retry_after = max(
            by_ip.retry_after if by_ip.limited else 0,
            by_account.retry_after if by_account.limited else 0,
        )
        raise rate_limited_error(retry_after)


def refresh_token_from_request(request: Request, payload: RefreshRequest | None) -> str | None:
    if payload is not None and payload.refresh_token:
        return payload.refresh_token
    cookie = request.cookies.get(get_settings().refresh_cookie_name)
    if not cookie:
        return None
    # Cookie отправляется браузером автоматически, поэтому требуем заголовок, который
    # кросс-сайтовая форма поставить не может (защита от CSRF поверх SameSite=Strict).
    if request.headers.get(CSRF_HEADER, "").lower() != "xmlhttprequest":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Missing CSRF header")
    if len(cookie) > 2048:
        return None
    return cookie


def invalid_credentials() -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid authentication credentials"
    )


@router.post("/login", response_model=TokenResponse | MfaChallengeResponse)
async def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> TokenResponse | MfaChallengeResponse:
    organization_slug = payload.organization_slug.strip().lower()
    email = str(payload.email).lower()
    await enforce_login_rate_limit(request, limiter, organization_slug, email)
    user = await db.scalar(
        select(User)
        .join(Organization, Organization.id == User.organization_id)
        .where(
            Organization.slug == organization_slug,
            Organization.is_active.is_(True),
            User.email == email,
        )
    )
    password_ok = await verify_password_async(
        payload.password, user.password_hash if user else None
    )
    if user is None or user.status != UserStatus.ACTIVE or not password_ok:
        settings = get_settings()
        await limiter.consume(login_ip_key(request), settings.login_ip_rate_limit_per_minute, 60)
        add_audit_log(
            db,
            request=request,
            action="auth.login_failed",
            object_type="user",
            organization_id=user.organization_id if user else None,
            object_id=user.id if user else None,
        )
        await db.commit()
        raise invalid_credentials()
    # Истёкший временный пароль сообщается только после верного пароля (без утечки сведений).
    if user.must_change_password and temporary_password_expired(user.temporary_password_expires_at):
        add_audit_log(
            db,
            request=request,
            action="auth.login_failed",
            object_type="user",
            organization_id=user.organization_id,
            object_id=user.id,
            new_values={"reason": "temporary_password_expired"},
        )
        await db.commit()
        raise api_error(
            status.HTTP_401_UNAUTHORIZED,
            "TEMPORARY_PASSWORD_EXPIRED",
            "The temporary password has expired; ask your teacher or administrator for a new one",
        )
    if user.mfa_enabled_at is not None:
        challenge = create_mfa_challenge(
            user_id=user.id, organization_id=user.organization_id, token_version=user.token_version
        )
        add_audit_log(
            db,
            request=request,
            action="auth.mfa_challenge_issued",
            object_type="user",
            organization_id=user.organization_id,
            actor_id=user.id,
            object_id=user.id,
        )
        await db.commit()
        return MfaChallengeResponse(
            mfa_token=challenge.token,
            mfa_expires_at=challenge.expires_at,
            expires_in=MFA_TOKEN_SECONDS,
        )
    return await start_session(db, response, user, request)


def mfa_token_invalid() -> HTTPException:
    return api_error(
        status.HTTP_401_UNAUTHORIZED,
        "MFA_TOKEN_INVALID",
        "The sign-in step has expired, sign in again",
    )


@router.post("/mfa/verify", response_model=TokenResponse)
async def verify_mfa(
    payload: MfaVerifyRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> TokenResponse:
    """Второй шаг входа: код приложения-аутентификатора или одноразовый код восстановления."""
    try:
        claims = decode_token(payload.mfa_token, "mfa")
    except TokenError as exc:
        raise mfa_token_invalid() from exc
    jti = str(claims["jti"])
    remaining = max(1, math.ceil(float(claims["exp"]) - utc_now().timestamp()))
    if await is_jti_revoked(jti):
        raise mfa_token_invalid()
    per_token = await limiter.consume(f"mfa:token:{jti}", MFA_ATTEMPTS_PER_TOKEN, remaining)
    if per_token.limited:
        await revoke_jti(jti, remaining)
        raise mfa_token_invalid()
    per_user = await limiter.consume(
        f"mfa:user:{claims['sub']}", get_settings().login_rate_limit_per_minute, 60
    )
    if per_user.limited:
        raise rate_limited_error(per_user.retry_after)
    row = (
        await db.execute(
            select(User, Organization.is_active)
            .join(Organization, Organization.id == User.organization_id)
            .where(User.id == claims["sub"])
        )
    ).first()
    user = row[0] if row else None
    if (
        user is None
        or not row[1]
        or user.status != UserStatus.ACTIVE
        or user.organization_id != claims.get("org")
        or user.token_version != claims.get("ver")
        or user.mfa_enabled_at is None
    ):
        raise mfa_token_invalid()
    user_id, organization_id = user.id, user.organization_id
    method = await consume_code(db, user, payload.code)
    if method is None:
        add_audit_log(
            db,
            request=request,
            action="auth.mfa_failed",
            object_type="user",
            organization_id=organization_id,
            actor_id=user_id,
            object_id=user_id,
        )
        await db.commit()
        raise api_error(
            status.HTTP_401_UNAUTHORIZED, "MFA_CODE_INVALID", "The verification code is not valid"
        )
    await revoke_jti(jti, remaining)
    audit_values: dict[str, object] = {"mfa_method": method}
    if method == "recovery":
        audit_values["recovery_codes_remaining"] = max(0, len(user.mfa_recovery_codes or []) - 1)
    return await start_session(db, response, user, request, audit_values=audit_values)


def unauthorized_clearing_cookies() -> JSONResponse:
    """401, удаляющий refresh-cookie и маркер сеанса (исключение не может нести два Set-Cookie)."""
    result = JSONResponse(
        status_code=status.HTTP_401_UNAUTHORIZED,
        content={"detail": "Invalid authentication credentials"},
    )
    clear_session_cookies(result)
    return result


@router.post("/refresh", response_model=TokenResponse)
async def refresh(
    request: Request,
    response: Response,
    payload: RefreshRequest | None = None,
    db: AsyncSession = Depends(get_db),
) -> TokenResponse | JSONResponse:
    refresh_token = refresh_token_from_request(request, payload)
    if not refresh_token:
        return unauthorized_clearing_cookies()
    try:
        claims = decode_token(refresh_token, "refresh")
    except TokenError:
        return unauthorized_clearing_cookies()
    stored = await db.scalar(
        select(RefreshToken).where(RefreshToken.token_hash == token_hash(refresh_token))
    )
    if stored is None:
        return unauthorized_clearing_cookies()
    now = utc_now()
    family_id, stored_id, stored_user_id = stored.family_id, stored.id, stored.user_id
    if stored.used_at or stored.revoked_at or stored.expires_at <= now:
        await db.execute(
            update(RefreshToken)
            .where(RefreshToken.family_id == family_id, RefreshToken.revoked_at.is_(None))
            .values(revoked_at=now)
        )
        add_audit_log(
            db,
            request=request,
            action="auth.refresh_reuse_detected",
            object_type="refresh_token_family",
            organization_id=claims.get("org"),
            actor_id=claims.get("sub"),
            object_id=family_id,
        )
        await db.commit()
        return unauthorized_clearing_cookies()
    row = (
        await db.execute(
            select(User, Organization.is_active)
            .join(Organization, Organization.id == User.organization_id)
            .where(User.id == claims["sub"])
        )
    ).first()
    user = row[0] if row else None
    if (
        user is None
        or not row[1]
        or user.status != UserStatus.ACTIVE
        or user.organization_id != claims.get("org")
        or user.token_version != claims.get("ver")
        or stored_user_id != user.id
    ):
        return unauthorized_clearing_cookies()
    user_id, organization_id = user.id, user.organization_id
    pair = create_token_pair(
        user_id=user_id,
        organization_id=organization_id,
        token_version=user.token_version,
        family_id=family_id,
    )
    # Условный UPDATE вместо read-modify-write: из двух параллельных refresh с одним
    # токеном ровно один помечает его использованным и выпускает новую пару.
    claimed = await db.execute(
        update(RefreshToken)
        .where(RefreshToken.id == stored_id, RefreshToken.used_at.is_(None))
        .values(used_at=now, replaced_by_id=pair.refresh_jti)
    )
    if claimed.rowcount != 1:
        # Параллельный refresh победил и уже выставил новые cookie — их не трогаем.
        await db.rollback()
        raise invalid_credentials()
    persist_pair(db, user_id, pair)
    add_audit_log(
        db,
        request=request,
        action="auth.token_refreshed",
        object_type="user",
        organization_id=organization_id,
        actor_id=user_id,
        object_id=user_id,
    )
    await db.commit()
    set_session_cookies(response, pair)
    return token_response(pair, user)


async def revoke_presented_access_token(request: Request) -> tuple[bool, str | None]:
    """Access-токен из Authorization — в denylist до истечения срока.

    Возвращает (отозван в общем списке, id пользователя токена)."""
    header = request.headers.get("authorization", "")
    if not header.lower().startswith("bearer "):
        return True, None
    try:
        claims = decode_token(header[7:].strip(), "access")
    except TokenError:
        return True, None
    remaining = int(claims["exp"] - utc_now().timestamp()) + 1
    shared = await revoke_access_token(str(claims.get("jti", "")), remaining)
    return shared, str(claims.get("sub")) if claims.get("sub") else None


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(
    request: Request,
    payload: RefreshRequest | None = None,
    db: AsyncSession = Depends(get_db),
) -> Response:
    refresh_token = refresh_token_from_request(request, payload)
    result = Response(status_code=status.HTTP_204_NO_CONTENT)
    clear_session_cookies(result)
    revoked_shared, access_user_id = await revoke_presented_access_token(request)
    stored = None
    if refresh_token:
        stored = await db.scalar(
            select(RefreshToken).where(RefreshToken.token_hash == token_hash(refresh_token))
        )
    user_id = stored.user_id if stored is not None else access_user_id
    if stored is not None:
        await db.execute(
            update(RefreshToken)
            .where(RefreshToken.family_id == stored.family_id, RefreshToken.revoked_at.is_(None))
            .values(revoked_at=utc_now())
        )
    user = await db.get(User, user_id) if user_id else None
    if user is not None and not revoked_shared:
        # Redis недоступен: другие реплики не увидят отзыв access-токена, поэтому
        # недействительными становятся все токены пользователя (logout на всех устройствах).
        user.token_version = int(user.token_version or 0) + 1
    if stored is not None or user is not None:
        add_audit_log(
            db,
            request=request,
            action="auth.logout",
            object_type="user",
            organization_id=user.organization_id if user else None,
            actor_id=user.id if user else None,
            object_id=user.id if user else None,
            new_values=None if revoked_shared else {"all_sessions_ended": True},
        )
        await db.commit()
    return result


@router.get("/me", response_model=UserResponse)
async def me(
    principal: Principal = Depends(current_principal), db: AsyncSession = Depends(get_db)
) -> UserResponse:
    groups = await groups_by_user(db, [principal.user.id])
    return user_response(
        principal.user, groups=groups[principal.user.id], permissions=principal.permissions
    )
