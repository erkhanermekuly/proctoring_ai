"""Отзыв токенов до истечения срока: access-токены при logout, MFA-токены после входа.

Access-токен живёт 15 минут; без denylist после logout он оставался бы действительным.
Redis — общий список для всех реплик; каждый процесс дополнительно помнит отозванное им
самим (локальный список).

Поведение при недоступном Redis (решение, ТЗ §22 + доступность экзаменов):
* проверка — fail-open по Redis: запрос не отклоняется из-за сбоя Redis, иначе авария
  Redis остановила бы все идущие экзамены. Локальный список процесса продолжает работать;
* отзыв — если запись в Redis не удалась, ``revoke_*`` возвращает False, и вызывающий код
  отзывает токены через БД (``users.token_version += 1``, logout на всех устройствах).
  Поэтому токен, отозванный во время сбоя, не принимается ни одной репликой;
* остаточный риск: токен, отозванный ДО сбоя Redis, другие реплики могут принять до конца
  его срока (≤ ACCESS_TOKEN_MINUTES), пока Redis недоступен.
"""

import logging
import time

from redis.exceptions import RedisError

from app.redis_client import get_redis

logger = logging.getLogger(__name__)
_local: dict[str, float] = {}


def _prune_local(now: float) -> None:
    if len(_local) > 10_000:
        for key in [key for key, expires in _local.items() if expires <= now]:
            _local.pop(key, None)


async def revoke_jti(jti: str, ttl_seconds: int) -> bool:
    """Отзывает токен по jti. False — общий список (Redis) недоступен, отзыв только локальный."""
    if not jti or ttl_seconds <= 0:
        return True
    now = time.monotonic()
    _local[jti] = now + ttl_seconds
    _prune_local(now)
    try:
        await get_redis().set(f"denylist:access:{jti}", "1", ex=ttl_seconds)
    except RedisError:
        logger.warning("Token denylist unavailable in Redis; using the process-local list")
        return False
    return True


async def is_jti_revoked(jti: str) -> bool:
    expires = _local.get(jti)
    if expires is not None and expires > time.monotonic():
        return True
    try:
        return bool(await get_redis().exists(f"denylist:access:{jti}"))
    except RedisError:
        return False


# Имена, которые используют HTTP- и WebSocket-авторизация (app.dependencies, app.realtime).
async def revoke_access_token(jti: str, ttl_seconds: int) -> bool:
    return await revoke_jti(jti, ttl_seconds)


async def is_access_token_revoked(jti: str) -> bool:
    return await is_jti_revoked(jti)


def reset_local_denylist() -> None:
    _local.clear()
