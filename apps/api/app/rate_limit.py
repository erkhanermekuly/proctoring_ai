"""Ограничение частоты запросов (ТЗ §22: auth, загрузки, приём событий, admin API).

Redis — основной счётчик, общий для всех реплик (фиксированное окно: INCR + EXPIRE). При
недоступности Redis работает локальный счётчик процесса: защита ослабевает, но не исчезает.

Лимиты по группам маршрутов (middleware, ответ 429 ``RATE_LIMITED`` + ``Retry-After``):

=================================================  ==========  =======================
группа                                             лимит       ключ
=================================================  ==========  =======================
загрузки (evidence, снимок личности, файлы         60/мин      пользователь (или IP)
ответов, вложения и импорт вопросов, импорт CSV)
приём событий ``POST /sessions/{id}/events``       240/мин     сессия
автосохранение ``PATCH /sessions/{id}/answers``    600/мин     сессия
изменения admin API (/admin, /policies,            300/мин     пользователь (или IP)
/integrations)
``POST /auth/refresh``                             60/мин      IP + refresh-cookie
=================================================  ==========  =======================

Вход ограничивается в самом эндпоинте (``app.auth_api``): LOGIN_RATE_LIMIT_PER_MINUTE на
учётную запись и LOGIN_IP_RATE_LIMIT_PER_MINUTE неудачных попыток на IP — высокий порог,
потому что компьютерный класс или кампус за NAT — это один адрес.
Пользователь для ключа берётся из access-токена без обращения к БД (проверка подписи);
без действительного токена ключом служит IP.
"""

import hashlib
import logging
import math
import re
import time
from dataclasses import dataclass
from typing import Literal, Protocol

from fastapi import FastAPI, HTTPException
from redis.exceptions import RedisError
from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from app.config import get_settings
from app.redis_client import get_redis
from app.security import TokenError, decode_token

logger = logging.getLogger(__name__)

INCREMENT_WITH_TTL = (
    "local n=redis.call('INCR',KEYS[1]); "
    "local ttl=redis.call('TTL',KEYS[1]); "
    "if n==1 or ttl<0 then redis.call('EXPIRE',KEYS[1],ARGV[1]); ttl=tonumber(ARGV[1]) end; "
    "return {n, ttl}"
)


@dataclass(frozen=True)
class RateDecision:
    limited: bool
    retry_after: int


class RateLimiter(Protocol):
    async def hit(self, key: str, limit: int, window_seconds: int) -> bool:
        """Учитывает попытку и возвращает True, если лимит превышен."""

    async def consume(self, key: str, limit: int, window_seconds: int) -> RateDecision:
        """Учитывает попытку; ``retry_after`` — секунды до конца окна."""

    async def peek(self, key: str, limit: int) -> RateDecision:
        """Проверяет лимит, не учитывая попытку."""


class MemoryRateLimiter:
    def __init__(self) -> None:
        self._counters: dict[str, tuple[int, float]] = {}

    def _current(self, key: str, now: float) -> tuple[int, float]:
        count, expires_at = self._counters.get(key, (0, 0.0))
        return (0, 0.0) if expires_at <= now else (count, expires_at)

    async def consume(self, key: str, limit: int, window_seconds: int) -> RateDecision:
        now = time.monotonic()
        count, expires_at = self._current(key, now)
        if count == 0:
            expires_at = now + window_seconds
        count += 1
        self._counters[key] = (count, expires_at)
        if len(self._counters) > 50_000:
            self._counters = {k: v for k, v in self._counters.items() if v[1] > now}
        return RateDecision(count > limit, max(1, math.ceil(expires_at - now)))

    async def peek(self, key: str, limit: int) -> RateDecision:
        now = time.monotonic()
        count, expires_at = self._current(key, now)
        return RateDecision(count >= limit, max(1, math.ceil(expires_at - now)))

    async def hit(self, key: str, limit: int, window_seconds: int) -> bool:
        return (await self.consume(key, limit, window_seconds)).limited


class RedisRateLimiter:
    def __init__(self) -> None:
        self._fallback = MemoryRateLimiter()

    async def consume(self, key: str, limit: int, window_seconds: int) -> RateDecision:
        try:
            count, ttl = await get_redis().eval(
                INCREMENT_WITH_TTL, 1, f"ratelimit:{key}", window_seconds
            )
        except RedisError:
            logger.warning("Rate limiter falling back to process-local counters")
            return await self._fallback.consume(key, limit, window_seconds)
        return RateDecision(int(count) > limit, max(1, int(ttl)))

    async def peek(self, key: str, limit: int) -> RateDecision:
        try:
            redis = get_redis()
            count = await redis.get(f"ratelimit:{key}")
            ttl = await redis.ttl(f"ratelimit:{key}")
        except RedisError:
            return await self._fallback.peek(key, limit)
        return RateDecision(int(count or 0) >= limit, max(1, int(ttl)))

    async def hit(self, key: str, limit: int, window_seconds: int) -> bool:
        return (await self.consume(key, limit, window_seconds)).limited


_limiter: RateLimiter | None = None


def get_rate_limiter() -> RateLimiter:
    global _limiter
    if _limiter is None:
        _limiter = RedisRateLimiter()
    return _limiter


def rate_limited_response(retry_after: int) -> JSONResponse:
    return JSONResponse(
        status_code=429,
        content={
            "detail": {
                "code": "RATE_LIMITED",
                "message": "Too many requests, retry later",
                "retry_after": retry_after,
            }
        },
        headers={"Retry-After": str(retry_after)},
    )


def rate_limited_error(retry_after: int) -> HTTPException:
    """То же, что ответ middleware, но для лимитов внутри эндпоинтов (вход, коды MFA)."""
    return HTTPException(
        status_code=429,
        detail={
            "code": "RATE_LIMITED",
            "message": "Too many attempts, retry later",
            "retry_after": retry_after,
        },
        headers={"Retry-After": str(retry_after)},
    )


KeyKind = Literal["user", "session", "refresh"]


@dataclass(frozen=True)
class RouteLimit:
    name: str
    methods: frozenset[str]
    pattern: re.Pattern[str]
    limit: int
    window_seconds: int
    key: KeyKind


def _rule(name: str, methods: str, pattern: str, limit: int, key: KeyKind) -> RouteLimit:
    return RouteLimit(name, frozenset(methods.split()), re.compile(pattern), limit, 60, key)


# Первое совпадение определяет группу (порядок важен: импорт CSV — загрузка, а не admin).
ROUTE_LIMITS: tuple[RouteLimit, ...] = (
    _rule("upload", "PUT", r"^/sessions/[^/]+/evidence/[^/]+/content$", 60, "user"),
    _rule("upload", "PUT", r"^/sessions/[^/]+/identity-check$", 60, "user"),
    _rule("upload", "PUT", r"^/sessions/[^/]+/answers/[^/]+/file$", 60, "user"),
    _rule("upload", "POST", r"^/questions/[^/]+/attachments$", 60, "user"),
    _rule("upload", "POST", r"^/question-banks/[^/]+/import$", 60, "user"),
    _rule("upload", "POST", r"^/admin/users/import$", 60, "user"),
    _rule("upload", "POST", r"^/admin/groups/[^/]+/import$", 60, "user"),
    _rule("upload", "PUT", r"^/account/face-reference$", 60, "user"),
    _rule("events", "POST", r"^/sessions/(?P<session>[^/]+)/events$", 240, "session"),
    _rule("autosave", "PATCH", r"^/sessions/(?P<session>[^/]+)/answers$", 600, "session"),
    _rule("refresh", "POST", r"^/auth/refresh$", 60, "refresh"),
    _rule(
        "admin", "POST PUT PATCH DELETE", r"^/(?:admin|policies|integrations)(?:/|$)", 300, "user"
    ),
)


def match_route_limit(method: str, path: str) -> tuple[RouteLimit, dict[str, str]] | None:
    for rule in ROUTE_LIMITS:
        if method not in rule.methods:
            continue
        match = rule.pattern.match(path)
        if match is not None:
            return rule, match.groupdict()
    return None


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()[:32]


def _client_ip(scope: Scope) -> str:
    client = scope.get("client")
    return str(client[0]) if client else "unknown"


def _user_or_ip(scope: Scope, headers: Headers) -> str:
    authorization = headers.get("authorization", "")
    if authorization.lower().startswith("bearer "):
        try:
            claims = decode_token(authorization[7:].strip(), "access")
        except TokenError:
            claims = None
        if claims and claims.get("sub"):
            return f"user:{claims['sub']}"
    return "ip:" + _digest(_client_ip(scope))


def limit_key(rule: RouteLimit, groups: dict[str, str], scope: Scope) -> str:
    headers = Headers(scope=scope)
    if rule.key == "session":
        return f"{rule.name}:session:{groups.get('session', '')}"
    if rule.key == "refresh":
        cookie = _cookie_value(headers, get_settings().refresh_cookie_name)
        return f"{rule.name}:{_digest(_client_ip(scope) + '|' + cookie)}"
    return f"{rule.name}:{_user_or_ip(scope, headers)}"


def _cookie_value(headers: Headers, name: str) -> str:
    for part in headers.get("cookie", "").split(";"):
        key, _, value = part.strip().partition("=")
        if key == name:
            return value
    return ""


class RateLimitMiddleware:
    """Чистый ASGI (без BaseHTTPMiddleware): тело запроса не читается и не буферизуется."""

    def __init__(self, app: ASGIApp, fastapi_app: FastAPI) -> None:
        self.app = app
        self.fastapi_app = fastapi_app
        self.prefix = get_settings().api_prefix

    def limiter(self) -> RateLimiter:
        # Тесты подменяют get_rate_limiter через dependency_overrides — middleware учитывает это.
        factory = self.fastapi_app.dependency_overrides.get(get_rate_limiter, get_rate_limiter)
        return factory()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        path = scope.get("path", "") if scope["type"] == "http" else ""
        if not path.startswith(self.prefix):
            await self.app(scope, receive, send)
            return
        matched = match_route_limit(scope["method"], path[len(self.prefix) :])
        if matched is None:
            await self.app(scope, receive, send)
            return
        rule, groups = matched
        try:
            decision = await self.limiter().consume(
                limit_key(rule, groups, scope), rule.limit, rule.window_seconds
            )
        except Exception:  # noqa: BLE001 - сбой лимитера не должен ронять запрос
            logger.exception("Rate limiter failed for group %s", rule.name)
            decision = RateDecision(False, 0)
        if decision.limited:
            logger.info("Rate limit exceeded for group %s", rule.name)
            await rate_limited_response(decision.retry_after)(scope, receive, send)
            return
        await self.app(scope, receive, send)


def install_rate_limits(app: FastAPI) -> None:
    """Лимиты для загрузок, приёма событий, автосохранения, refresh и admin API (ТЗ §22)."""
    app.add_middleware(RateLimitMiddleware, fastapi_app=app)
