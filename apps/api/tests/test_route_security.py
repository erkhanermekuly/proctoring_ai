"""Инвариант безопасности маршрутов: у каждого эндпоинта есть проверка доступа.

Обход дерева зависимостей FastAPI каждого маршрута: защищённым считается маршрут, который
разрешает ``current_principal`` (токен доступа; через ``require_permission`` тоже) или
``lms_client`` (HMAC-подпись запроса LMS). Публичные маршруты перечислены явно с причиной —
новый эндпоинт без проверки доступа (забытый ``Depends``) роняет тест, а не уходит в релиз.
"""

from fastapi.routing import APIRoute, APIWebSocketRoute

from app.dependencies import current_principal
from app.lms_api import lms_client
from app.main import app

PREFIX = "/api/v1"
# (метод, путь) → почему без аутентификации.
PUBLIC = {
    ("POST", "/auth/login"): "вход: лимиты по IP и учётной записи",
    ("POST", "/auth/mfa/email"): "отправка кода по подписанному MFA-токену до выдачи сессии",
    ("POST", "/auth/mfa/verify"): "второй шаг входа по одноразовому MFA-токену",
    ("POST", "/auth/refresh"): "refresh-cookie + CSRF-заголовок",
    ("POST", "/auth/logout"): "отзыв по refresh-cookie",
    ("POST", "/auth/lms/launch"): "обмен одноразового токена запуска из LMS",
    ("GET", "/health"): "проверка живости",
    ("GET", "/processing-policy"): "профиль обработки origin: читается до входа и разрешений",
    ("GET", "/ready"): "готовность зависимостей для оркестратора",
    ("GET", "/media/{token}"): "подписанная короткоживущая ссылка (JWT media)",
    ("WS", "/ws/sessions/{session_id}"): "аутентификация первым сообщением auth (realtime.py)",
}


def dependency_calls(dependant) -> set:
    calls = set()
    for dependency in dependant.dependencies:
        calls.add(dependency.call)
        calls |= dependency_calls(dependency)
    return calls


def api_routes():
    """Маршруты приложения, включая вложенные роутеры (FastAPI ≥ 0.140 хранит обёртки)."""

    def walk(routes, prefix=""):
        for route in routes:
            if type(route).__name__ == "_IncludedRouter":
                sub = getattr(route.include_context, "prefix", "") or ""
                yield from walk(route.original_router.routes, prefix + sub)
            elif isinstance(route, APIRoute):
                for method in route.methods:
                    yield method, prefix + route.path, route
            elif isinstance(route, APIWebSocketRoute):
                yield "WS", prefix + route.path, route

    yield from walk(app.routes)


def test_every_api_route_requires_authentication_or_is_explicitly_public() -> None:
    unprotected = []
    seen_public = set()
    for method, path, route in api_routes():
        if method == "HEAD" or not path.startswith(PREFIX):
            continue
        key = (method, path.removeprefix(PREFIX))
        calls = dependency_calls(route.dependant)
        if current_principal in calls or lms_client in calls:
            assert key not in PUBLIC, f"{key} is protected now: remove it from PUBLIC"
            continue
        if key in PUBLIC:
            seen_public.add(key)
            continue
        unprotected.append(key)
    assert unprotected == [], f"routes without an access check: {sorted(unprotected)}"
    assert sorted(set(PUBLIC) - seen_public) == [], "PUBLIC lists routes that no longer exist"


def test_lms_server_routes_are_signed() -> None:
    """Серверный API для LMS — только с HMAC-подписью клиента (не токеном пользователя);
    управление клиентами (/integrations/lms/clients) — обычный API администратора."""
    lms = [
        (method, path, route)
        for method, path, route in api_routes()
        if path.startswith(f"{PREFIX}/integrations/lms/")
        and not path.startswith(f"{PREFIX}/integrations/lms/clients")
    ]
    assert len(lms) >= 4, "LMS server routes are expected"
    for method, path, route in lms:
        calls = dependency_calls(route.dependant)
        assert lms_client in calls, f"{method} {path} is not signed"
        assert current_principal not in calls, f"{method} {path} must not accept user tokens"
