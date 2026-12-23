"""Вход, второй фактор (TOTP), обновление и отзыв токенов, профиль текущего пользователя.

Refresh-токен передаётся только в HttpOnly cookie (в JSON его нет — XSS не получает
долгоживущий секрет). Тело ``{refresh_token}`` по-прежнему принимается от API-клиентов,
но новый токен они получают тоже только в Set-Cookie.
"""

import hashlib
import logging
import math
import secrets
import unicodedata

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app import ad_auth, email_mfa
from app.accounts import (
    clear_session_cookies,
    groups_by_user,
    persist_pair,
    relaxed_dev_password,
    roles_for_codes,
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
from app.models import AuditLog, Organization, RefreshToken, User, UserStatus
from app.processing_policy import organization_profile
from app.rate_limit import RateLimiter, get_rate_limiter, rate_limited_error
from app.schemas import LoginRequest, RefreshRequest, TokenResponse, UserResponse
from app.schemas_accounts import EmailChallengeRequest, MfaChallengeResponse, MfaVerifyRequest
from app.schemas_exams import error_responses
from app.security import (
    MFA_TOKEN_SECONDS,
    TokenError,
    create_mfa_challenge,
    create_token_pair,
    decode_token,
    hash_password_async,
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
MFA_FAILURES_PER_HOUR = 30


def client_ip(request: Request) -> str:
    # uvicorn запускается с --proxy-headers и доверенным адресом шлюза, поэтому
    # request.client.host уже содержит адрес студента, а не адрес прокси.
    return request.client.host if request.client else "unknown"


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def login_ip_key(request: Request) -> str:
    return "login:ip:" + _digest(client_ip(request))


def canonical_identity(value: str) -> str:
    """Форма для ключа лимита: без регистра, диакритики и невидимых символов.

    MySQL (utf8mb4_unicode_ci) находит учётную запись и по «ünivérsity» или по адресу с мягким
    переносом, поэтому ключ по строке как есть давал бы каждому такому варианту свой счётчик —
    и перебор пароля одной учётной записи без ограничения."""
    decomposed = unicodedata.normalize("NFKD", value)
    kept = (char for char in decomposed if unicodedata.category(char) not in {"Mn", "Cf", "Cc"})
    return "".join(kept).casefold().strip()


def login_account_key(organization_slug: str, email: str) -> str:
    identity = f"{canonical_identity(organization_slug)}:{canonical_identity(email)}"
    return "login:account:" + _digest(identity)


def login_account_ip_key(request: Request, organization_slug: str, email: str) -> str:
    identity = f"{canonical_identity(organization_slug)}:{canonical_identity(email)}"
    return "login:account-ip:" + _digest(f"{identity}|{client_ip(request)}")


# Неудачных попыток учётной записи со всех адресов (во столько раз больше, чем с одного):
# распределённый перебор ограничен, а чужие попытки с другого адреса не блокируют владельца.
ACCOUNT_WIDE_FACTOR = 3


async def enforce_login_rate_limit(
    request: Request, limiter: RateLimiter, organization_slug: str, email: str
) -> None:
    """Считаются только неудачные попытки (после проверки пароля, ``record_login_failure``):
    по IP (шум с одного адреса), по учётной записи с этого IP (перебор пароля) и по учётной
    записи со всех адресов (распределённый перебор). Верный пароль счётчики не расходует,
    поэтому однокурсник не может заблокировать вход студента частыми входами под его именем."""
    settings = get_settings()
    per_account = settings.login_rate_limit_per_minute
    decisions = [
        await limiter.peek(login_ip_key(request), settings.login_ip_rate_limit_per_minute),
        await limiter.peek(login_account_ip_key(request, organization_slug, email), per_account),
        await limiter.peek(
            login_account_key(organization_slug, email), per_account * ACCOUNT_WIDE_FACTOR
        ),
    ]
    limited = [decision for decision in decisions if decision.limited]
    if limited:
        raise rate_limited_error(max(decision.retry_after for decision in limited))


async def record_login_failure(
    request: Request, limiter: RateLimiter, organization_slug: str, email: str
) -> None:
    settings = get_settings()
    per_account = settings.login_rate_limit_per_minute
    await limiter.consume(login_ip_key(request), settings.login_ip_rate_limit_per_minute, 60)
    await limiter.consume(login_account_ip_key(request, organization_slug, email), per_account, 60)
    await limiter.consume(
        login_account_key(organization_slug, email), per_account * ACCOUNT_WIDE_FACTOR, 60
    )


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


# Отказы каталога, о которых сообщается пользователю (только после верного логина в AD).
AD_REFUSALS = {
    "password_expired": (
        "AD_PASSWORD_EXPIRED",
        "The university account password has expired; change it and sign in again",
    ),
    "account_locked": (
        "AD_ACCOUNT_LOCKED",
        "The university account is locked; contact the IT department",
    ),
    "account_disabled": (
        "AD_ACCOUNT_LOCKED",
        "The university account is disabled; contact the IT department",
    ),
}
AD_ROLE_CODES = {ad_auth.STUDENT: "STUDENT", ad_auth.TEACHER: "TEACHER"}
# Причины отказа AD, которые пишутся только в журнал аудита: пользователь получает обычный 401
# (по ответу нельзя узнать, есть ли такой логин в каталоге).
AD_MISSES = {
    "invalid_credentials": "AD_INVALID_PASSWORD",
    "not_found": "AD_LOGIN_NOT_FOUND",
    "ambiguous": "AD_LOGIN_AMBIGUOUS",
}


class DirectoryRefusal(Exception):
    def __init__(self, code: str, message: str, login: str | None = None) -> None:
        super().__init__(code)
        self.code = code
        self.message = message
        self.login = login


class DirectoryMiss(Exception):
    """AD не подтвердил вход (нет логина, неверный пароль): для журнала аудита, не для ответа."""

    def __init__(self, error: ad_auth.AdAuthError) -> None:
        super().__init__(error.reason)
        self.reason = AD_MISSES.get(error.reason, "AD_INVALID_PASSWORD")
        self.details = {
            key: value
            for key, value in (("directory_login", error.login), ("ad_code", error.ad_code))
            if value
        }


async def unusable_password_hash() -> str:
    """Хеш случайного секрета: у учётной записи из AD нет локального пароля."""
    return await hash_password_async(secrets.token_urlsafe(32))


async def link_to_directory(db: AsyncSession, request: Request, user: User) -> None:
    """Существующая учётная запись впервые подтверждена паролем AD.

    Выданный временный пароль больше не нужен (иначе студента заставили бы сменить локальный
    пароль, которым он не пользуется), а аудит ``LINKED_ACTION`` запрещает преподавателю,
    создавшему запись, выдавать ей новый пароль (groups_api.may_take_over_account)."""
    temporary = user.must_change_password
    if temporary:
        await db.commit()  # очередь хеширования — без соединения с БД (см. login)
        password_hash = await unusable_password_hash()
        user.must_change_password = False
        user.temporary_password_expires_at = None
        user.password_hash = password_hash
    linked = await db.scalar(
        select(AuditLog.id)
        .where(
            AuditLog.organization_id == user.organization_id,
            AuditLog.object_type == "user",
            AuditLog.object_id == user.id,
            AuditLog.action == ad_auth.LINKED_ACTION,
        )
        .limit(1)
    )
    if linked is None or temporary:
        add_audit_log(
            db,
            request=request,
            action=ad_auth.LINKED_ACTION,
            object_type="user",
            organization_id=user.organization_id,
            object_id=user.id,
            new_values={"temporary_password_cleared": temporary},
        )


async def directory_user(
    db: AsyncSession, request: Request, organization: Organization, login: str, password: str
) -> User | None:
    """Учётная запись, подтверждённая паролем AD (создаётся при первом входе), или None.

    DirectoryRefusal — каталог подтвердил логин, но вход невозможен (пароль истёк, запись
    заблокирована, запись не студента и не преподавателя); DirectoryMiss — логина нет в каталоге
    или пароль неверен; ad_auth.DirectoryUnavailable — сбой.
    """
    settings = get_settings()
    try:
        found = await run_in_threadpool(ad_auth.authenticate, login, password, settings)
    except ad_auth.AdAuthError as exc:
        refusal = AD_REFUSALS.get(exc.reason)
        if refusal is not None:
            raise DirectoryRefusal(*refusal, login=exc.login) from exc
        raise DirectoryMiss(exc) from exc
    organization_id, email = organization.id, found.email
    user = await db.scalar(
        select(User).where(User.organization_id == organization_id, User.email == email)
    )
    if user is None:
        role_code = AD_ROLE_CODES.get(found.kind)
        if role_code is None:
            logger.warning("AD login of a record outside student/teacher containers refused")
            raise DirectoryRefusal(
                "AD_ACCOUNT_NOT_ALLOWED",
                "This university account is not a student or teacher account; "
                "ask the administrator to create an account",
                login=found.login or None,
            )
        await db.commit()  # очередь хеширования — без соединения с БД (см. login)
        password_hash = await unusable_password_hash()
        roles = await roles_for_codes(db, organization_id, [role_code])
        user = User(
            organization_id=organization_id,
            email=email,
            full_name=found.full_name,
            password_hash=password_hash,
            status=UserStatus.ACTIVE,
        )
        user.roles = roles
        try:
            # Точка сохранения: при гонке откатывается только эта вставка, а не вся сессия
            # (полный rollback истёк бы загруженные объекты, и их чтение в async упало бы).
            async with db.begin_nested():
                db.add(user)
        except IntegrityError:
            # Тот же человек входит одновременно с двух вкладок: запись уже создана.
            return await db.scalar(
                select(User).where(User.organization_id == organization_id, User.email == email)
            )
        add_audit_log(
            db,
            request=request,
            action="user.created",
            object_type="user",
            organization_id=organization_id,
            object_id=user.id,
            new_values={"source": "active_directory", "roles": [role_code]},
        )
    elif user.status == UserStatus.ACTIVE:
        await link_to_directory(db, request, user)
    return user


async def reject_login(
    db: AsyncSession,
    request: Request,
    limiter: RateLimiter,
    organization_slug: str,
    login_value: str,
    user: User | None,
    reason: str | None = None,
    *,
    organization: Organization | None = None,
    details: dict[str, str] | None = None,
) -> None:
    """Неудачный вход: счётчик ограничения попыток и запись аудита ``auth.login_failed``.

    ``details`` — сведения каталога для разбора (``directory_login`` — логин записи AD, которую
    каталог нашёл; ``ad_code`` — подкод ошибки AD). Введённый логин сам по себе не пишется: в поле
    логина по ошибке набирают и пароль.
    """
    await record_login_failure(request, limiter, organization_slug, login_value)
    values = {**({"reason": reason} if reason else {}), **(details or {})}
    organization_id = user.organization_id if user else None
    if organization_id is None and organization is not None:
        organization_id = organization.id
    add_audit_log(
        db,
        request=request,
        action="auth.login_failed",
        object_type="user",
        organization_id=organization_id,
        object_id=user.id if user else None,
        new_values=values or None,
    )
    await db.commit()


@router.post(
    "/login",
    response_model=TokenResponse | MfaChallengeResponse,
    responses=error_responses(
        {
            401: [
                "TEMPORARY_PASSWORD_EXPIRED",
                "AD_PASSWORD_EXPIRED",
                "AD_ACCOUNT_LOCKED",
            ],
            403: ["AD_ACCOUNT_NOT_ALLOWED"],
            503: ["DIRECTORY_UNAVAILABLE"],
        }
    ),
)
async def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> TokenResponse | MfaChallengeResponse:
    """Вход по e-mail и паролю локальной учётной записи или по логину и паролю Active
    Directory университета (если настроен: app.ad_auth)."""
    organization_slug = payload.organization_slug.strip().lower()
    login_value = payload.email.lower()
    await enforce_login_rate_limit(request, limiter, organization_slug, login_value)
    organization = await db.scalar(
        select(Organization).where(
            Organization.slug == organization_slug, Organization.is_active.is_(True)
        )
    )
    user = None
    if organization is not None:
        user = await db.scalar(
            select(User).where(User.organization_id == organization.id, User.email == login_value)
        )
    # Проверка пароля ждёт очереди (PASSWORD_HASH_CONCURRENCY), а каталог может и зависнуть:
    # соединение с БД на это время возвращается в пул, иначе массовый вход занимает его целиком
    # и останавливает идущие экзамены.
    await db.commit()
    password_ok = await verify_password_async(
        payload.password, user.password_hash if user else None
    )
    if payload.dev_admin:
        # This shortcut only narrows normal password login. It never supplies credentials.
        cfg = get_settings()
        password_ok = bool(
            password_ok
            and cfg.is_development
            and cfg.dev_admin_user_id
            and user
            and user.id == cfg.dev_admin_user_id
            and {role.code for role in user.roles} == {"ADMINISTRATOR"}
        )
    via_directory = False
    directory_miss: DirectoryMiss | None = None
    if (
        not payload.dev_admin
        and not (user is not None and password_ok)
        and organization is not None
        and ad_auth.applies_to(get_settings(), organization_slug)
    ):
        try:
            directory_account = await directory_user(
                db, request, organization, payload.email, payload.password
            )
        except DirectoryRefusal as refusal:
            await reject_login(
                db,
                request,
                limiter,
                organization_slug,
                login_value,
                user,
                refusal.code,
                organization=organization,
                details={"directory_login": refusal.login} if refusal.login else None,
            )
            status_code = (
                status.HTTP_403_FORBIDDEN
                if refusal.code == "AD_ACCOUNT_NOT_ALLOWED"
                else status.HTTP_401_UNAUTHORIZED
            )
            raise api_error(status_code, refusal.code, refusal.message) from None
        except ad_auth.DirectoryUnavailable:
            raise api_error(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "DIRECTORY_UNAVAILABLE",
                "The university directory is unavailable; try again later",
            ) from None
        except DirectoryMiss as miss:
            directory_miss, directory_account = miss, None
        if directory_account is not None:
            user, password_ok, via_directory = directory_account, True, True
    if user is None or user.status != UserStatus.ACTIVE or not password_ok:
        await reject_login(
            db,
            request,
            limiter,
            organization_slug,
            login_value,
            user,
            directory_miss.reason if directory_miss else None,
            organization=organization,
            details=directory_miss.details if directory_miss else None,
        )
        raise invalid_credentials()
    # Истёкший временный пароль сообщается только после верного пароля (без утечки сведений).
    if (
        not via_directory
        and user.must_change_password
        and temporary_password_expired(user.temporary_password_expires_at)
    ):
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
    email_step = email_mfa.eligible(user)
    if user.mfa_enabled_at is not None or email_step:
        challenge = create_mfa_challenge(
            user_id=user.id,
            organization_id=user.organization_id,
            token_version=user.token_version,
            email=email_step,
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
            email_challenge=email_step,
            mfa_token=challenge.token,
            mfa_expires_at=challenge.expires_at,
            expires_in=MFA_TOKEN_SECONDS,
        )
    return await start_session(
        db,
        response,
        user,
        request,
        audit_values={"method": "active_directory"} if via_directory else None,
    )


def mfa_token_invalid() -> HTTPException:
    return api_error(
        status.HTTP_401_UNAUTHORIZED,
        "MFA_TOKEN_INVALID",
        "The sign-in step has expired, sign in again",
    )


@router.post("/mfa/email")
async def send_email_code(
    payload: EmailChallengeRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
):
    try:
        claims = decode_token(payload.mfa_token, "mfa")
    except TokenError as exc:
        raise mfa_token_invalid() from exc
    jti = claims["jti"]
    if not claims.get("email_challenge") or await is_jti_revoked(jti):
        raise mfa_token_invalid()
    decision = await limiter.consume(f"email-address:{claims['sub']}", 8, 600)
    if decision.limited:
        raise rate_limited_error(decision.retry_after)
    user = await db.scalar(
        select(User)
        .join(Organization)
        .where(
            Organization.is_active,
            User.id == claims["sub"],
            User.organization_id == claims["org"],
            User.token_version == claims["ver"],
            User.status == UserStatus.ACTIVE,
        )
    )
    if not user or not email_mfa.eligible(user):
        raise mfa_token_invalid()
    if user.email.casefold() != payload.email.strip().casefold():
        raise api_error(422, "EMAIL_MISMATCH", "Enter the registered address")
    remaining = max(1, math.ceil(claims["exp"] - utc_now().timestamp()))
    await email_mfa.send(user, jti, remaining, limiter)
    add_audit_log(
        db,
        request=request,
        action="auth.email_code_sent",
        object_type="user",
        organization_id=user.organization_id,
        actor_id=user.id,
        object_id=user.id,
    )
    await db.commit()
    return {"sent": True}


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
    # Неудачные коды за час (NIST SP 800-63B §5.2.2): минутный лимит позволял перебирать
    # шестизначный код бесконечно (~4 % успеха в сутки при известном пароле).
    hourly_key = f"mfa:user-failures:{claims['sub']}"
    hourly = await limiter.peek(hourly_key, MFA_FAILURES_PER_HOUR)
    if hourly.limited:
        raise rate_limited_error(hourly.retry_after)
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
        or (
            not email_mfa.eligible(user)
            if claims.get("email_challenge")
            else user.mfa_enabled_at is None
        )
    ):
        raise mfa_token_invalid()
    user_id, organization_id = user.id, user.organization_id
    method = (
        await email_mfa.consume(user, jti, remaining, payload.code)
        if claims.get("email_challenge")
        else await consume_code(db, user, payload.code)
    )
    if method is None:
        await limiter.consume(hourly_key, MFA_FAILURES_PER_HOUR, 3600)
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
    return await start_session(
        db, response, user, request, audit_values=audit_values, email_verified=method == "email"
    )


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
        or (email_mfa.eligible(user) and not claims.get("email_verified"))
        or stored_user_id != user.id
        # Сеанс, начатый временным паролем, не продлевается после истечения его срока.
        or (
            user.must_change_password
            and temporary_password_expired(user.temporary_password_expires_at)
        )
    ):
        return unauthorized_clearing_cookies()
    user_id, organization_id = user.id, user.organization_id
    pair = create_token_pair(
        user_id=user_id,
        organization_id=organization_id,
        token_version=user.token_version,
        family_id=family_id,
        email_verified=claims.get("email_verified") is True,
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
    return token_response(
        pair,
        user,
        email_verified=claims.get("email_verified") is True,
        profile=await organization_profile(db, organization_id),
    )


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
    profile = user_response(
        principal.user,
        groups=groups[principal.user.id],
        permissions=principal.permissions,
        profile=principal.processing_profile,
    )
    profile.relaxed_dev_password = relaxed_dev_password(principal.user)
    profile.processing_profile = principal.processing_profile
    return profile
