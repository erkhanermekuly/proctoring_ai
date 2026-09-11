"""POST /auth/login и связанные endpoints (ТЗ §18, §22)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.audit import write_audit
from ...core.config import settings
from ...core.db import get_db
from ...core.errors import Forbidden, Unauthorized
from ...core.middleware import client_ip
from ...core.ratelimit import check_rate_limit
from ...core.security import decode_token, generate_mfa_secret, generate_recovery_codes, hash_token, mfa_provisioning_uri, verify_mfa_code
from ...core.time import utcnow
from ...models.auth import Organization
from ...schemas.auth import (
    ChangePasswordRequest,
    LoginRequest,
    MeResponse,
    MfaEnableRequest,
    MfaEnableResponse,
    MfaSetupResponse,
    MfaVerifyRequest,
    RefreshRequest,
    TokenPair,
    UserOut,
)
from ...schemas.common import OkResponse
from ...services import auth as auth_service
from ..deps import CurrentUser, get_current_user

router = APIRouter(prefix="/auth", tags=["auth"])

REFRESH_COOKIE = "proctoring_refresh"


def _set_refresh_cookie(response: Response, token: str | None) -> None:
    if not token:
        return
    response.set_cookie(
        REFRESH_COOKIE,
        token,
        max_age=settings.refresh_token_days * 24 * 3600,
        httponly=True,
        secure=settings.cookie_secure or settings.is_production,
        samesite="strict",
        path=f"{settings.api_prefix}/auth",
        domain=settings.cookie_domain,
    )


def _clear_refresh_cookie(response: Response) -> None:
    response.delete_cookie(REFRESH_COOKIE, path=f"{settings.api_prefix}/auth", domain=settings.cookie_domain)


def _csrf_guard(request: Request) -> None:
    """При cookie-auth требуем кастомный заголовок (защита от CSRF, ТЗ §22)."""
    if REFRESH_COOKIE in request.cookies and request.headers.get("x-requested-with") is None:
        raise Forbidden("Требуется заголовок X-Requested-With", code="csrf")


@router.post("/login", response_model=TokenPair)
async def login(body: LoginRequest, request: Request, response: Response, db: AsyncSession = Depends(get_db, scope="function")) -> TokenPair:
    ip = client_ip(request)
    await check_rate_limit("auth", ip)
    await check_rate_limit("auth", f"login:{str(body.email).lower()}")
    tokens = await auth_service.login(db, login=str(body.email), password=body.password, organization_slug=body.organization, ip=ip, user_agent=request.headers.get("user-agent"))
    _set_refresh_cookie(response, tokens.get("refresh_token"))
    return TokenPair(**tokens)


@router.post("/mfa/verify", response_model=TokenPair)
async def mfa_verify(body: MfaVerifyRequest, request: Request, response: Response, db: AsyncSession = Depends(get_db, scope="function")) -> TokenPair:
    ip = client_ip(request)
    await check_rate_limit("auth", f"mfa:{ip}")
    payload = decode_token(body.mfa_token, "mfa")
    tokens = await auth_service.verify_mfa_login(db, user_id=str(payload["sub"]), code=body.code, ip=ip, user_agent=request.headers.get("user-agent"))
    _set_refresh_cookie(response, tokens.get("refresh_token"))
    return TokenPair(**tokens)


@router.post("/refresh", response_model=TokenPair)
async def refresh(request: Request, response: Response, body: RefreshRequest | None = None, db: AsyncSession = Depends(get_db, scope="function")) -> TokenPair:
    ip = client_ip(request)
    await check_rate_limit("auth", f"refresh:{ip}")
    raw = (body.refresh_token if body else None) or request.cookies.get(REFRESH_COOKIE)
    if raw and not (body and body.refresh_token):
        _csrf_guard(request)
    if not raw:
        raise Unauthorized("Refresh token отсутствует", code="refresh_missing")
    tokens = await auth_service.refresh(db, raw_token=raw, ip=ip, user_agent=request.headers.get("user-agent"))
    _set_refresh_cookie(response, tokens.get("refresh_token"))
    return TokenPair(**tokens)


@router.post("/logout", response_model=OkResponse)
async def logout(request: Request, response: Response, body: RefreshRequest | None = None, everywhere: bool = False, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    raw = (body.refresh_token if body else None) or request.cookies.get(REFRESH_COOKIE)
    await auth_service.logout(db, raw_token=raw, user_id=user.id, everywhere=everywhere)
    await write_audit(db, action="auth.logout", object_type="user", object_id=user.id, actor_id=user.id, organization_id=user.organization_id, ip=user.ip, user_agent=user.user_agent, details={"everywhere": everywhere})
    _clear_refresh_cookie(response)
    return OkResponse(message="Сеанс завершён")


@router.get("/me", response_model=MeResponse)
async def me(user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> MeResponse:
    org = (await db.execute(select(Organization).where(Organization.id == user.organization_id))).scalar_one()
    return MeResponse(
        user=UserOut.model_validate(user.user),
        roles=user.roles,
        permissions=sorted(user.permissions),
        mfa_passed=user.mfa_passed,
        organization={"id": org.id, "name": org.name, "slug": org.slug, "locale_default": org.locale_default, "branding": org.branding or {}, "timezone": org.timezone},
        server_time=utcnow(),
    )


@router.post("/mfa/setup", response_model=MfaSetupResponse)
async def mfa_setup(user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> MfaSetupResponse:
    u = user.user
    assert u is not None
    if u.mfa_enabled:
        raise Forbidden("MFA уже включён", code="mfa_already_enabled")
    secret = generate_mfa_secret()
    u.mfa_secret = secret
    db.add(u)
    return MfaSetupResponse(secret=secret, otpauth_uri=mfa_provisioning_uri(secret, u.email))


@router.post("/mfa/enable", response_model=MfaEnableResponse)
async def mfa_enable(body: MfaEnableRequest, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> MfaEnableResponse:
    u = user.user
    assert u is not None
    if not u.mfa_secret or not verify_mfa_code(u.mfa_secret, body.code):
        raise Forbidden("Неверный код подтверждения", code="mfa_invalid")
    codes = generate_recovery_codes()
    u.mfa_enabled = True
    u.mfa_recovery_hashes = [hash_token(c) for c in codes]
    db.add(u)
    await write_audit(db, action="auth.mfa_enabled", object_type="user", object_id=u.id, actor_id=u.id, organization_id=u.organization_id, ip=user.ip, user_agent=user.user_agent)
    return MfaEnableResponse(enabled=True, recovery_codes=codes)


@router.post("/mfa/disable", response_model=OkResponse)
async def mfa_disable(body: MfaEnableRequest, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    u = user.user
    assert u is not None
    if not verify_mfa_code(u.mfa_secret, body.code):
        raise Forbidden("Неверный код подтверждения", code="mfa_invalid")
    if settings.mfa_required_for_admin and user.is_admin():
        raise Forbidden("Для административных ролей MFA обязателен (ТЗ §22)", code="mfa_required")
    u.mfa_enabled = False
    u.mfa_secret = None
    u.mfa_recovery_hashes = None
    db.add(u)
    await write_audit(db, action="auth.mfa_disabled", object_type="user", object_id=u.id, actor_id=u.id, organization_id=u.organization_id, ip=user.ip)
    return OkResponse(message="MFA отключён")


@router.post("/password", response_model=OkResponse)
async def change_password(body: ChangePasswordRequest, response: Response, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    assert user.user is not None
    await auth_service.change_password(db, user.user, current=body.current_password, new=body.new_password, ip=user.ip)
    _clear_refresh_cookie(response)
    return OkResponse(message="Пароль изменён, все сеансы завершены")
