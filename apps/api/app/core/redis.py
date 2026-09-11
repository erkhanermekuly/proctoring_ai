"""Redis: pub/sub для WebSocket-реплик, rate limiting, идемпотентность, кэш (ADR-006)."""

from __future__ import annotations

from redis.asyncio import Redis, from_url

from .config import settings

_client: Redis | None = None


def get_redis() -> Redis | None:
    global _client
    if not settings.redis_url or settings.is_test and not settings.redis_url.startswith("redis://"):
        return None
    if _client is None:
        _client = from_url(settings.redis_url, encoding="utf-8", decode_responses=True, socket_connect_timeout=2, socket_timeout=5)
    return _client


def set_redis(client: Redis | None) -> None:
    global _client
    _client = client


async def redis_ping() -> bool:
    r = get_redis()
    if r is None:
        return False
    try:
        return bool(await r.ping())
    except Exception:  # noqa: BLE001
        return False


async def close_redis() -> None:
    global _client
    if _client is not None:
        try:
            await _client.aclose()
        except Exception:  # noqa: BLE001
            pass
    _client = None
