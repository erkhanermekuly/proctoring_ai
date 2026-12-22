import asyncio
import functools
import hashlib
import secrets
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import jwt
from pwdlib import PasswordHash
from pwdlib.hashers.argon2 import Argon2Hasher

from app.config import get_settings

password_hash = PasswordHash.recommended()
# Второй шаг входа (MFA): короткоживущий токен без прав, только для /auth/mfa/verify.
MFA_TOKEN_SECONDS = 300
# Алфавит временных паролей без похожих символов (0/O, 1/l/I): их диктуют и печатают.
TEMPORARY_PASSWORD_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # noqa: S105


class TokenError(ValueError):
    pass


@dataclass(frozen=True)
class TokenPair:
    access_token: str
    refresh_token: str
    access_expires_at: datetime
    refresh_expires_at: datetime
    refresh_jti: str
    family_id: str

    @property
    def access_expires_in(self) -> int:
        """Секунды жизни access-токена (клиент считает срок от момента ответа)."""
        return get_settings().access_token_minutes * 60


@dataclass(frozen=True)
class MfaChallenge:
    token: str
    jti: str
    expires_at: datetime


def hash_password(password: str) -> str:
    return password_hash.hash(password)


# Хеш случайного пароля: проверка против него выравнивает время ответа для
# несуществующих пользователей и не даёт перебирать e-mail по задержке.
_DUMMY_PASSWORD_HASH = password_hash.hash(secrets.token_urlsafe(32))


def verify_password_constant_time(password: str, encoded: str | None) -> bool:
    if encoded is None:
        password_hash.verify(password, _DUMMY_PASSWORD_HASH)
        return False
    return password_hash.verify(password, encoded)


# Argon2 занимает десятки миллисекунд CPU: в event loop это блокировало бы все запросы
# процесса (500 студентов входят одновременно), поэтому хеширование — в пуле потоков.
@functools.lru_cache(maxsize=1)
def _password_pool() -> ThreadPoolExecutor:
    return ThreadPoolExecutor(
        max_workers=get_settings().password_hash_concurrency, thread_name_prefix="password"
    )


async def _in_password_pool[**P, T](task: Callable[P, T], *args: P.args, **kwargs: P.kwargs) -> T:
    """Отдельный малый пул: в общем (40 потоков) 40 входов сразу занимали бы 2,5 ГБ памяти."""
    call = functools.partial(task, *args, **kwargs)
    return await asyncio.get_running_loop().run_in_executor(_password_pool(), call)


async def hash_password_async(password: str) -> str:
    return await _in_password_pool(hash_password, password)


async def verify_password_async(password: str, encoded: str | None) -> bool:
    return await _in_password_pool(verify_password_constant_time, password, encoded)


# Сгенерированные временные пароли (≈95 бит случайности, действуют до первой смены) хешируются
# облегчённым Argon2id: перебор такого секрета невозможен и при дешёвом хеше, а импорт
# тысячи студентов не занимает минуты CPU. Проверка идёт общим ``password_hash`` —
# параметры берутся из самой строки хеша. Пароли, придуманные людьми, — только стандартно.
_temporary_password_hash = PasswordHash(
    (Argon2Hasher(time_cost=1, memory_cost=8192, parallelism=1),)
)


async def hash_temporary_password_async(password: str) -> str:
    return await _in_password_pool(_temporary_password_hash.hash, password)


def temporary_password_deadline() -> datetime | None:
    """Срок действия нового временного пароля (TEMPORARY_PASSWORD_TTL_DAYS; 0 — бессрочно)."""
    days = get_settings().temporary_password_ttl_days
    return datetime.now(UTC) + timedelta(days=days) if days else None


def temporary_password_expired(expires_at: datetime | None) -> bool:
    if expires_at is None:
        return False
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    return expires_at <= datetime.now(UTC)


def generate_temporary_password() -> str:
    """Временный пароль (≈95 бит): четыре группы по 4 символа, например ``Kq7m-x9Pt-…``."""
    groups = [
        "".join(secrets.choice(TEMPORARY_PASSWORD_ALPHABET) for _ in range(4)) for _ in range(4)
    ]
    return "-".join(groups)


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def decode_token(token: str, expected_type: str) -> dict[str, Any]:
    settings = get_settings()
    try:
        payload = jwt.decode(
            token,
            settings.jwt_secret,
            algorithms=["HS256"],
            issuer=settings.jwt_issuer,
            options={"require": ["exp", "iat", "iss", "sub", "type", "jti"]},
        )
    except jwt.PyJWTError as exc:
        raise TokenError("Invalid or expired token") from exc
    if payload.get("type") != expected_type:
        raise TokenError("Unexpected token type")
    return payload


def create_token_pair(
    *,
    user_id: str,
    organization_id: str,
    token_version: int,
    family_id: str | None = None,
    email_verified: bool = False,
) -> TokenPair:
    settings = get_settings()
    now = datetime.now(UTC)
    access_exp = now + timedelta(minutes=settings.access_token_minutes)
    refresh_exp = now + timedelta(days=settings.refresh_token_days)
    access_jti = str(uuid.uuid4())
    refresh_jti = str(uuid.uuid4())
    family = family_id or str(uuid.uuid4())
    common = {
        "sub": user_id,
        "org": organization_id,
        "ver": token_version,
        "iss": settings.jwt_issuer,
        "iat": now,
    }
    if email_verified:
        common["email_verified"] = True
    access = jwt.encode(
        {**common, "type": "access", "jti": access_jti, "exp": access_exp},
        settings.jwt_secret,
        algorithm="HS256",
    )
    refresh = jwt.encode(
        {
            **common,
            "type": "refresh",
            "jti": refresh_jti,
            "family": family,
            "nonce": secrets.token_hex(8),
            "exp": refresh_exp,
        },
        settings.jwt_secret,
        algorithm="HS256",
    )
    return TokenPair(access, refresh, access_exp, refresh_exp, refresh_jti, family)


def create_mfa_challenge(
    *, user_id: str, organization_id: str, token_version: int, email: bool = False
) -> MfaChallenge:
    """Токен второго шага входа: не даёт доступа к API (тип ``mfa``), живёт 5 минут."""
    settings = get_settings()
    now = datetime.now(UTC)
    expires_at = now + timedelta(seconds=MFA_TOKEN_SECONDS)
    jti = str(uuid.uuid4())
    token = jwt.encode(
        {
            "sub": user_id,
            "org": organization_id,
            "ver": token_version,
            "iss": settings.jwt_issuer,
            "iat": now,
            "exp": expires_at,
            "type": "mfa",
            "email_challenge": email,
            "jti": jti,
        },
        settings.jwt_secret,
        algorithm="HS256",
    )
    return MfaChallenge(token=token, jti=jti, expires_at=expires_at)
