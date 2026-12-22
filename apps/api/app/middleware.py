"""Корреляция, access-лог, HTTP-метрики и JSON-ответ 500 для каждого запроса (ТЗ §25).

Чистый ASGI-middleware (без BaseHTTPMiddleware): подключается в ``app.main`` последним, то
есть самым внешним из пользовательских, поэтому видит и ответы rate limit (429).

- ``X-Correlation-Id``: значение клиента/шлюза, если оно ``[A-Za-z0-9._-]{1,64}``, иначе UUID;
  кладётся в ``request.state.correlation_id`` (аудит), в контекст логов и в заголовок ответа.
- Access-лог: метод, шаблон маршрута (``/api/v1/sessions/{session_id}/answers``), статус,
  длительность, correlation_id. Ни фактического пути, ни query string (там бывают e-mail,
  ФИО, токены ссылок на медиа), ни IP/User-Agent.
- Метрики: ``proctoring_http_*`` по шаблону маршрута, ``proctoring_ws_connections``.
- Необработанное исключение → лог с трассировкой и correlation_id, клиенту — JSON
  ``{"detail": {"code": "INTERNAL_ERROR", "message", "correlation_id"}}`` со статусом 500.
"""

import asyncio
import functools
import json
import logging
import re
import time
import weakref
from typing import Any
from uuid import uuid4

from starlette.routing import compile_path
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app import metrics
from app.config import get_settings
from app.logging_config import correlation_id_var

# AuditLog.correlation_id — String(64); произвольный заголовок не должен ломать запись аудита.
CORRELATION_ID_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
CORRELATION_HEADER = b"x-correlation-id"
# Шлюз ставит заголовок всем ответам; API ставит его сам — на случай прямого обращения к нему.
NOSNIFF_HEADER = (b"x-content-type-options", b"nosniff")
# Пробы балансировщика/healthcheck пишутся в access-лог на уровне DEBUG (метрики — всегда).
QUIET_ROUTES = frozenset({"/api/v1/health", "/api/v1/ready"})
# Метод от клиента — произвольный токен: в метки попадают только стандартные.
KNOWN_METHODS = frozenset({"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"})

access_logger = logging.getLogger("app.access")
error_logger = logging.getLogger("app.errors")


def normalize_correlation_id(value: str | None) -> str:
    if value and CORRELATION_ID_PATTERN.fullmatch(value):
        return value
    return str(uuid4())


def _header(scope: Scope, name: bytes) -> str | None:
    for key, value in scope.get("headers") or ():
        if key.lower() == name:
            return value.decode("latin-1")
    return None


def _context_template(scope: Scope) -> str | None:
    """Полный шаблон маршрута (с префиксом /api/v1) после маршрутизации FastAPI.

    FastAPI 0.14x не копирует маршруты подключённых роутеров: ``scope["route"].path`` у
    HTTP-маршрута — без префикса, полный путь лежит в «эффективном контексте» маршрута.
    """
    fastapi_scope = scope.get("fastapi")
    context = (
        fastapi_scope.get("effective_route_context") if isinstance(fastapi_scope, dict) else None
    )
    for candidate in (
        getattr(context, "path", None),
        getattr(getattr(context, "starlette_route", None), "path", None),
        getattr(scope.get("route"), "path", None),
    ):
        if isinstance(candidate, str) and candidate:
            return candidate
    return None


# Ключ — объект приложения (не id(): после сборки мусора id переиспользуется).
_template_cache: "weakref.WeakKeyDictionary[Any, list[tuple[re.Pattern[str], str]]]" = (
    weakref.WeakKeyDictionary()
)


def _collect_templates(routes: Any, out: list[str]) -> None:
    for route in routes or ():
        contexts = getattr(route, "effective_route_contexts", None)
        if callable(contexts):
            for context in contexts():
                template = getattr(context, "path", "") or getattr(
                    getattr(context, "starlette_route", None), "path", ""
                )
                if isinstance(template, str) and template:
                    out.append(template)
            continue
        template = getattr(route, "path", None)
        if isinstance(template, str) and template:
            out.append(template)


def _lookup_template(scope: Scope) -> str | None:
    """Шаблон для запроса, отклонённого до маршрутизации (например, 429 rate limit)."""
    app = scope.get("app")
    router = getattr(app, "router", None)
    if router is None:
        return None
    compiled = _template_cache.get(app)
    if compiled is None:
        templates: list[str] = []
        try:
            _collect_templates(getattr(router, "routes", None), templates)
            compiled = [(compile_path(template)[0], template) for template in templates]
        except Exception:  # noqa: BLE001 - внутренности роутера другой версии
            compiled = []
        _template_cache[app] = compiled
    path = str(scope.get("path") or "")
    for pattern, template in compiled:
        if pattern.match(path):
            return template
    return None


def route_template(scope: Scope) -> str:
    """Шаблон маршрута для логов и меток метрик; ``__unmatched__`` для неизвестных путей
    (произвольный путь в метке метрики — неограниченная кардинальность)."""
    return _context_template(scope) or _lookup_template(scope) or metrics.UNMATCHED_ROUTE


def _with_correlation_header(message: Message, correlation_id: str) -> None:
    headers = [
        (key, value)
        for key, value in message.get("headers") or ()
        if key.lower() != CORRELATION_HEADER
    ]
    headers.append((CORRELATION_HEADER, correlation_id.encode("latin-1")))
    if not any(key.lower() == NOSNIFF_HEADER[0] for key, _ in headers):
        headers.append(NOSNIFF_HEADER)
    message["headers"] = headers


def internal_error_body(correlation_id: str) -> bytes:
    return json.dumps(
        {
            "detail": {
                "code": "INTERNAL_ERROR",
                "message": "Internal server error",
                "correlation_id": correlation_id,
            }
        }
    ).encode()


# Сколько ждать, пока шлюз заберёт ответ и перестанет присылать отклонённое тело.
UNREAD_BODY_SECONDS = 2.0


class UnreadBodyMiddleware:
    """Ранний отказ доходит до клиента, даже если тело запроса ещё в пути.

    Медиа-маршруты отвечают до чтения тела (нет права, закрытая фаза, запрет профиля). uvicorn
    после такого ответа закрывает соединение, шлюз получает обрыв посреди отправки тела и отдаёт
    клиенту 502 вместо 403: старый клиент считает это сбоем сети и повторяет отправку. Поэтому
    ответ уходит сразу, а остаток тела принимается и отбрасывается по частям — без разбора, без
    накопления и не дольше ``UNREAD_BODY_SECONDS``; шлюз, получив ответ, закрывает соединение сам.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not (
            (_header(scope, b"content-length") or "0").strip() != "0"
            or _header(scope, b"transfer-encoding")
        ):
            await self.app(scope, receive, send)
            return
        unread = True

        async def receive_tracking() -> Message:
            nonlocal unread
            message = await receive()
            if message["type"] != "http.request" or not message.get("more_body", False):
                unread = False
            return message

        async def send_then_discard(message: Message) -> None:
            if (
                message["type"] != "http.response.body"
                or message.get("more_body", False)
                or not unread
            ):
                await send(message)
                return
            await send({**message, "more_body": True})
            try:
                async with asyncio.timeout(UNREAD_BODY_SECONDS):
                    while unread:
                        await receive_tracking()
            except TimeoutError:
                pass
            await send({"type": "http.response.body", "body": b""})

        await self.app(scope, receive_tracking, send_then_discard)


LARGE_BODY_BYTES = 1024 * 1024
# Серверный API LMS аутентифицируется подписью тела (HMAC), а не токеном пользователя.
LARGE_BODY_EXEMPT_PREFIXES = ("/api/v1/integrations/lms/",)
UNAUTHORIZED_BODY = json.dumps({"detail": "Invalid authentication credentials"}).encode()


def _declared_large_body(scope: Scope) -> bool:
    length = _header(scope, b"content-length")
    if length is not None:
        return not length.isdigit() or int(length) > LARGE_BODY_BYTES
    # Тело без длины (chunked) может быть любым — та же проверка, что и для большого.
    return (_header(scope, b"transfer-encoding") or "").strip().lower() not in {"", "identity"}


class LargeBodyAuthMiddleware:
    """Тело больше ``LARGE_BODY_BYTES`` — только с действительным токеном доступа.

    FastAPI читает и разбирает JSON-тело запроса раньше, чем выполняются зависимости
    авторизации, поэтому без этой проверки анонимный клиент мог бы заставить API держать в
    памяти тело любого размера, разрешённого шлюзом (до 50 МБ), и исчерпать память контейнера.
    Здесь проверяется только подпись и срок токена (дёшево, без БД и чтения тела); отзыв,
    права и состояние учётной записи по-прежнему проверяет маршрут.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (
            scope["type"] == "http"
            and str(scope.get("method", "")).upper() in {"POST", "PUT", "PATCH"}
            and not str(scope.get("path", "")).startswith(LARGE_BODY_EXEMPT_PREFIXES)
            and _declared_large_body(scope)
            and not self._valid_access_token(scope)
        ):
            await send(
                {
                    "type": "http.response.start",
                    "status": 401,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(UNAUTHORIZED_BODY)).encode()),
                        (b"www-authenticate", b"Bearer"),
                        (b"cache-control", b"no-store"),
                    ],
                }
            )
            await send({"type": "http.response.body", "body": UNAUTHORIZED_BODY})
            return
        await self.app(scope, receive, send)

    @staticmethod
    def _valid_access_token(scope: Scope) -> bool:
        from app.security import TokenError, decode_token

        authorization = _header(scope, b"authorization") or ""
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() != "bearer" or not token.strip():
            return False
        try:
            decode_token(token.strip(), "access")
        except TokenError:
            return False
        return True


# Маршруты, которые принимают, отдают или пересылают медиа студента. На развёртывании
# LOCAL_ONLY и HYBRID_IDENTITY они закрыты целиком (план, P0-02; ADR-013): серверная проверка
# личности HYBRID идёт только через свой маршрут identity-hybrid, а не через эти. Вложения
# вопросов (GET /media/<token>) сюда не входят: это учебный материал, его вид проверяет сам
# маршрут.
MEDIA_ROUTES: tuple[tuple[str, str], ...] = (
    ("PUT", "/sessions/{session_id}/identity-check"),
    ("POST", "/sessions/{session_id}/identity-probe"),
    ("POST", "/sessions/{session_id}/identity-checks/{check_id}/download-url"),
    ("POST", "/sessions/{session_id}/identity-reference/download-url"),
    ("POST", "/sessions/{session_id}/evidence"),
    ("PUT", "/sessions/{session_id}/evidence/{evidence_id}/content"),
    ("POST", "/sessions/{session_id}/evidence/{evidence_id}/download-url"),
    ("POST", "/sessions/{session_id}/recording"),
    ("POST", "/sessions/{session_id}/live/signal"),
    ("POST", "/me/sessions/{session_id}/live/signal"),
    ("PUT", "/sessions/{session_id}/answers/{question_id}/file"),
    ("POST", "/sessions/{session_id}/post-test/{round_id}/transcribe/{number}"),
    ("PUT", "/account/face-reference"),
    ("POST", "/media/presign"),
)
MEDIA_DISABLED_BODY = json.dumps(
    {"detail": {"code": "MEDIA_DISABLED", "message": "Media processing is disabled"}}
).encode()
# Снимки лица HYBRID_IDENTITY (ADR-013 §4): проба студента и очная регистрация эталона
# сотрудником. Они не входят в MEDIA_ROUTES: на origin LOCAL_ONLY закрыты целиком, на остальных
# пропускаются только с Content-Length в пределах лимита. Право, профиль и фаза проверяются в
# самом маршруте до чтения тела.
HYBRID_FACE_ROUTES = (
    ("POST", "/sessions/{session_id}/identity-hybrid/verify"),
    ("PUT", "/sessions/{session_id}/identity-hybrid/reference"),
)
CAPTURE_TOO_LARGE_BODY = json.dumps(
    {"detail": {"code": "IDENTITY_CAPTURE_TOO_LARGE", "message": "Probe exceeds size limit"}}
).encode()
CONTENT_LENGTH_REQUIRED_BODY = json.dumps(
    {"detail": {"code": "CONTENT_LENGTH_REQUIRED", "message": "Content-Length is required"}}
).encode()


@functools.cache
def _media_patterns(prefix: str) -> tuple[tuple[str, re.Pattern[str]], ...]:
    return tuple((method, compile_path(prefix + path)[0]) for method, path in MEDIA_ROUTES)


class LocalOnlyMediaMiddleware:
    """Развёртывание с локальным профилем: медиа-маршруты отвечают ``403 MEDIA_DISABLED`` до
    чтения тела (любой профиль, кроме ``SERVER_ASSISTED``, в том числе ``HYBRID_IDENTITY``).
    Остаток тела отбрасывает ``UnreadBodyMiddleware``.

    Проверки в самих маршрутах (``require_server_media``) остаются и работают по замороженному
    профилю попытки. Здесь — заслон уровня origin: FastAPI разбирает тело раньше зависимостей
    маршрута, а кадр, клип или звук не должны даже читаться сервером, какой бы клиент их ни
    прислал (старая вкладка, прямой запрос к API, другая роль).
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            refusal = (403, MEDIA_DISABLED_BODY) if self._refused(scope) else _probe_refusal(scope)
            if refusal is not None:
                status, body = refusal
                await send(
                    {
                        "type": "http.response.start",
                        "status": status,
                        "headers": [
                            (b"content-type", b"application/json"),
                            (b"content-length", str(len(body)).encode()),
                            (b"cache-control", b"no-store"),
                            # Тело не разбирается: соединение закрывается после ответа.
                            (b"connection", b"close"),
                        ],
                    }
                )
                await send({"type": "http.response.body", "body": body})
                return
        await self.app(scope, receive, send)

    @staticmethod
    def _refused(scope: Scope) -> bool:
        settings = get_settings()
        if settings.processing_profile == "SERVER_ASSISTED":
            return False
        method = str(scope.get("method", "")).upper()
        path = str(scope.get("path") or "")
        return any(
            method == allowed and pattern.match(path)
            for allowed, pattern in _media_patterns(settings.api_prefix)
        )


def _probe_refusal(scope: Scope) -> tuple[int, bytes] | None:
    """Проба лица HYBRID: отказ до чтения тела по профилю origin и заявленному размеру."""
    settings = get_settings()
    method, path = str(scope.get("method", "")).upper(), str(scope.get("path") or "")
    if not any(
        method == route_method and pattern.match(path)
        for route_method, pattern in _face_patterns(settings.api_prefix)
    ):
        return None
    if settings.processing_profile == "LOCAL_ONLY":
        return 403, MEDIA_DISABLED_BODY
    try:
        length = int(_header(scope, b"content-length") or "")
    except ValueError:
        return 411, CONTENT_LENGTH_REQUIRED_BODY
    if length <= 0 or length > settings.identity_check_max_bytes:
        return 413, CAPTURE_TOO_LARGE_BODY
    return None


@functools.cache
def _face_patterns(prefix: str) -> tuple[tuple[str, re.Pattern[str]], ...]:
    return tuple((method, compile_path(prefix + path)[0]) for method, path in HYBRID_FACE_ROUTES)


class CorrelationIdMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            await self._http(scope, receive, send)
        elif scope["type"] == "websocket":
            await self._websocket(scope, receive, send)
        else:
            await self.app(scope, receive, send)

    @staticmethod
    def _bind(scope: Scope) -> str:
        correlation_id = normalize_correlation_id(_header(scope, CORRELATION_HEADER))
        scope.setdefault("state", {})["correlation_id"] = correlation_id
        return correlation_id

    async def _http(self, scope: Scope, receive: Receive, send: Send) -> None:
        correlation_id = self._bind(scope)
        token = correlation_id_var.set(correlation_id)
        method = str(scope.get("method", "GET")).upper()
        if method not in KNOWN_METHODS:
            method = "OTHER"
        response: dict[str, Any] = {"status": 500, "started": False}
        started = time.perf_counter()

        async def send_with_correlation(message: Message) -> None:
            if message["type"] == "http.response.start":
                response["started"] = True
                response["status"] = int(message["status"])
                _with_correlation_header(message, correlation_id)
            await send(message)

        metrics.HTTP_IN_FLIGHT.inc()
        try:
            await self.app(scope, receive, send_with_correlation)
        except Exception:
            response["status"] = 500
            error_logger.exception(
                "unhandled exception",
                extra={
                    "method": method,
                    "route": route_template(scope),
                    "correlation_id": correlation_id,
                },
            )
            if response["started"]:
                raise
            body = internal_error_body(correlation_id)
            await send(
                {
                    "type": "http.response.start",
                    "status": 500,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode()),
                        (b"cache-control", b"no-store"),
                        (CORRELATION_HEADER, correlation_id.encode("latin-1")),
                        NOSNIFF_HEADER,
                    ],
                }
            )
            await send({"type": "http.response.body", "body": body})
        finally:
            duration = time.perf_counter() - started
            metrics.HTTP_IN_FLIGHT.dec()
            self._observe(scope, method, int(response["status"]), duration, correlation_id)
            correlation_id_var.reset(token)

    @staticmethod
    def _observe(
        scope: Scope, method: str, status: int, duration: float, correlation_id: str
    ) -> None:
        try:
            route = route_template(scope)
            metrics.HTTP_REQUESTS.labels(method, route, str(status)).inc()
            metrics.HTTP_DURATION.labels(method, route).observe(duration)
            if status >= 500:
                metrics.HTTP_SERVER_ERRORS.labels(method, route).inc()
            level = logging.INFO
            if status >= 500:
                level = logging.WARNING
            elif route in QUIET_ROUTES and status < 400:
                level = logging.DEBUG
            access_logger.log(
                level,
                "%s %s %s",
                method,
                route,
                status,
                extra={
                    "method": method,
                    "route": route,
                    "status": status,
                    "duration_ms": round(duration * 1000, 1),
                    "correlation_id": correlation_id,
                },
            )
        except Exception:  # noqa: BLE001 - наблюдаемость не должна ломать ответ
            error_logger.debug("access log/metrics failed", exc_info=True)

    async def _websocket(self, scope: Scope, receive: Receive, send: Send) -> None:
        correlation_id = self._bind(scope)
        token = correlation_id_var.set(correlation_id)
        state = {"accepted": False}
        started = time.perf_counter()

        async def send_tracking(message: Message) -> None:
            if message["type"] == "websocket.accept" and not state["accepted"]:
                state["accepted"] = True
                metrics.ws_connection_opened()
            await send(message)

        try:
            await self.app(scope, receive, send_tracking)
        finally:
            if state["accepted"]:
                metrics.ws_connection_closed()
            access_logger.info(
                "WS %s closed",
                route_template(scope),
                extra={
                    "method": "WS",
                    "route": route_template(scope),
                    "accepted": state["accepted"],
                    "duration_ms": round((time.perf_counter() - started) * 1000, 1),
                    "correlation_id": correlation_id,
                },
            )
            correlation_id_var.reset(token)
