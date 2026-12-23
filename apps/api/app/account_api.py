"""Собственная учётная запись: смена пароля и MFA (TOTP). Владелец — домен «учётные записи».

Эндпоинты доступны и до завершения настройки учётной записи (временный пароль, обязательная
MFA): именно здесь пользователь её завершает.
"""

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.accounts import relaxed_dev_password, revoke_refresh_tokens, start_session
from app.audit import add_audit_log
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, current_principal
from app.errors import api_error
from app.mfa import (
    MfaState,
    consume_code,
    generate_recovery_codes,
    hash_recovery_code,
    match_totp,
    new_secret,
    open_state,
    otpauth_uri,
    qr_svg,
    seal_state,
)
from app.models import User
from app.password_policy import ensure_password_policy
from app.rate_limit import RateLimiter, get_rate_limiter, rate_limited_error
from app.schemas import TokenResponse
from app.schemas_accounts import (
    MfaCodeRequest,
    MfaDisableRequest,
    MfaSetupResponse,
    MfaStatusResponse,
    PasswordChangeRequest,
    RecoveryCodesResponse,
)
from app.security import hash_password_async, verify_password_async
from app.timeutils import utc_now

router = APIRouter(prefix="/account", tags=["account"])


async def limit_sensitive_attempts(limiter: RateLimiter, principal: Principal, kind: str) -> None:
    """Проверки пароля и кодов MFA: не больше LOGIN_RATE_LIMIT_PER_MINUTE в минуту."""
    decision = await limiter.consume(
        f"account:{kind}:{principal.user.id}", get_settings().login_rate_limit_per_minute, 60
    )
    if decision.limited:
        raise rate_limited_error(decision.retry_after)


async def load_user_for_update(db: AsyncSession, user_id: str) -> User:
    user = await db.scalar(
        select(User)
        .where(User.id == user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if user is None:  # pragma: no cover - principal только что загружен
        raise api_error(status.HTTP_404_NOT_FOUND, "USER_NOT_FOUND", "User not found")
    return user


def invalid_password() -> Exception:
    # 422, а не 401: клиент трактует 401 как потерю сессии (обновление токена и выход), а
    # здесь пользователь аутентифицирован — неверно лишь значение поля «текущий пароль».
    return api_error(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "CURRENT_PASSWORD_INVALID",
        "The current password is wrong",
    )


def invalid_code() -> Exception:
    return api_error(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "MFA_CODE_INVALID",
        "The verification code is not valid",
    )


@router.post("/password", response_model=TokenResponse)
async def change_password(
    payload: PasswordChangeRequest,
    request: Request,
    response: Response,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> TokenResponse:
    """Новый пароль → новые токены; все прочие сеансы пользователя завершаются."""
    await limit_sensitive_attempts(limiter, principal, "password")
    user = principal.user
    # Принудительная смена временного пароля: он только что введён при входе, а при выдаче все
    # прежние сеансы завершены — повторно его не спрашиваем. В остальных случаях текущий пароль
    # обязателен (защита от смены пароля из перехваченного сеанса).
    forced = bool(user.must_change_password) and payload.current_password is None
    # Очередь хеширования — без соединения с БД (см. auth_api.login): группа, впервые вошедшая
    # с временными паролями, меняет их одновременно.
    await db.commit()
    if not forced and (
        payload.current_password is None
        or not await verify_password_async(payload.current_password, user.password_hash)
    ):
        raise invalid_password()
    if not relaxed_dev_password(user):
        ensure_password_policy(payload.new_password, user.email)
    if await verify_password_async(payload.new_password, user.password_hash):
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "PASSWORD_REUSED",
            "The new password must differ from the current one",
        )
    encoded = await hash_password_async(payload.new_password)
    user = await load_user_for_update(db, principal.user.id)
    user.password_hash = encoded
    user.must_change_password = False
    user.temporary_password_expires_at = None
    user.password_changed_at = utc_now()
    # token_version: прочие access-токены недействительны сразу; refresh-семьи отозваны.
    user.token_version = int(user.token_version or 0) + 1
    await revoke_refresh_tokens(db, user.id)
    return await start_session(
        db,
        response,
        user,
        request,
        action="account.password_changed",
        email_verified=principal.email_verified,
    )


@router.get("/mfa", response_model=MfaStatusResponse)
async def mfa_status(principal: Principal = Depends(current_principal)) -> MfaStatusResponse:
    user = principal.user
    return MfaStatusResponse(
        enabled=user.mfa_enabled_at is not None,
        enabled_at=user.mfa_enabled_at,
        required=principal.mfa_required,
        pending_setup=user.mfa_enabled_at is None and user.mfa_secret_encrypted is not None,
        recovery_codes_remaining=len(user.mfa_recovery_codes or []) if user.mfa_enabled_at else 0,
    )


@router.post("/mfa/setup", response_model=MfaSetupResponse)
async def mfa_setup(
    request: Request,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
) -> MfaSetupResponse:
    """Новый секрет (ещё не активен до /enable). Повторный вызов заменяет секрет."""
    if principal.user.mfa_enabled_at is not None:
        raise api_error(status.HTTP_409_CONFLICT, "MFA_ALREADY_ENABLED", "Disable two-factor first")
    user = await load_user_for_update(db, principal.user.id)
    secret = new_secret()
    user.mfa_secret_encrypted = seal_state(MfaState(secret))
    user.mfa_recovery_codes = None
    uri = otpauth_uri(secret, user.email)
    add_audit_log(
        db,
        request=request,
        action="account.mfa_setup_started",
        object_type="user",
        organization_id=user.organization_id,
        actor_id=user.id,
        object_id=user.id,
    )
    await db.commit()
    return MfaSetupResponse(secret=secret, otpauth_uri=uri, qr_svg=qr_svg(uri))


@router.post("/mfa/enable", response_model=RecoveryCodesResponse)
async def mfa_enable(
    payload: MfaCodeRequest,
    request: Request,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> RecoveryCodesResponse:
    """Подтверждение кодом из приложения; ответ — 10 одноразовых кодов восстановления."""
    await limit_sensitive_attempts(limiter, principal, "mfa")
    if principal.user.mfa_enabled_at is not None:
        raise api_error(status.HTTP_409_CONFLICT, "MFA_ALREADY_ENABLED", "Already enabled")
    user = await load_user_for_update(db, principal.user.id)
    state = open_state(user.mfa_secret_encrypted)
    if state is None:
        raise api_error(status.HTTP_409_CONFLICT, "MFA_SETUP_REQUIRED", "Start the setup first")
    step = match_totp(state.secret, payload.code, last_step=state.last_step)
    if step is None:
        raise invalid_code()
    codes = generate_recovery_codes()
    user.mfa_secret_encrypted = seal_state(MfaState(state.secret, step))
    user.mfa_recovery_codes = [hash_recovery_code(code) for code in codes]
    user.mfa_enabled_at = utc_now()
    add_audit_log(
        db,
        request=request,
        action="account.mfa_enabled",
        object_type="user",
        organization_id=user.organization_id,
        actor_id=user.id,
        object_id=user.id,
    )
    await db.commit()
    return RecoveryCodesResponse(recovery_codes=codes)


@router.post("/mfa/recovery-codes", response_model=RecoveryCodesResponse)
async def mfa_regenerate_recovery_codes(
    payload: MfaCodeRequest,
    request: Request,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> RecoveryCodesResponse:
    """Новый набор кодов восстановления (старые перестают действовать)."""
    await limit_sensitive_attempts(limiter, principal, "mfa")
    user = await load_user_for_update(db, principal.user.id)
    if user.mfa_enabled_at is None:
        raise api_error(status.HTTP_409_CONFLICT, "MFA_NOT_ENABLED", "Two-factor is not enabled")
    if await consume_code(db, user, payload.code, allow_recovery=False) != "totp":
        raise invalid_code()
    codes = generate_recovery_codes()
    user.mfa_recovery_codes = [hash_recovery_code(code) for code in codes]
    add_audit_log(
        db,
        request=request,
        action="account.mfa_recovery_codes_regenerated",
        object_type="user",
        organization_id=user.organization_id,
        actor_id=user.id,
        object_id=user.id,
    )
    await db.commit()
    return RecoveryCodesResponse(recovery_codes=codes)


@router.post("/mfa/disable", status_code=status.HTTP_204_NO_CONTENT)
async def mfa_disable(
    payload: MfaDisableRequest,
    request: Request,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> Response:
    """Отключение: пароль + код (TOTP или восстановления). Для ролей с обязательной MFA
    доступ к API снова закроется до повторного подключения."""
    await limit_sensitive_attempts(limiter, principal, "mfa")
    if principal.user.mfa_enabled_at is None:
        raise api_error(status.HTTP_409_CONFLICT, "MFA_NOT_ENABLED", "Two-factor is not enabled")
    if not await verify_password_async(payload.password, principal.user.password_hash):
        raise invalid_password()
    user = await load_user_for_update(db, principal.user.id)
    method = await consume_code(db, user, payload.code)
    if method is None:
        raise invalid_code()
    user.mfa_secret_encrypted = None
    user.mfa_recovery_codes = None
    user.mfa_enabled_at = None
    add_audit_log(
        db,
        request=request,
        action="account.mfa_disabled",
        object_type="user",
        organization_id=user.organization_id,
        actor_id=user.id,
        object_id=user.id,
        new_values={"mfa_method": method},
    )
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
