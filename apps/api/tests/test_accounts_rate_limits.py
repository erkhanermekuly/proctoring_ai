"""Ограничение частоты (ТЗ §22): middleware по группам маршрутов и лимиты входа."""

import pytest
from fastapi.testclient import TestClient

import app.rate_limit as rate_limit
from app.config import get_settings
from app.rate_limit import MemoryRateLimiter, match_route_limit
from tests.conftest import PASSWORD, bearer, login
from tests.helpers_accounts import post_login


@pytest.fixture
def tight_limits(monkeypatch: pytest.MonkeyPatch) -> None:
    rule = rate_limit._rule  # noqa: SLF001 - те же правила с маленькими лимитами
    monkeypatch.setattr(
        rate_limit,
        "ROUTE_LIMITS",
        (
            rule("upload", "PUT", r"^/sessions/[^/]+/identity-check$", 2, "user"),
            rule("events", "POST", r"^/sessions/(?P<session>[^/]+)/events$", 2, "session"),
            rule("autosave", "PATCH", r"^/sessions/(?P<session>[^/]+)/answers$", 2, "session"),
            rule("refresh", "POST", r"^/auth/refresh$", 2, "refresh"),
            rule(
                "admin",
                "POST PUT PATCH DELETE",
                r"^/(?:admin|policies|integrations)(?:/|$)",
                2,
                "user",
            ),
        ),
    )


def test_route_groups_match_contract_paths() -> None:
    cases = {
        ("PUT", "/sessions/s1/evidence/e1/content"): "upload",
        ("PUT", "/sessions/s1/identity-check"): "upload",
        ("PUT", "/sessions/s1/answers/q1/file"): "upload",
        ("POST", "/questions/q1/attachments"): "upload",
        ("POST", "/admin/users/import"): "upload",
        ("POST", "/admin/groups/g1/import"): "upload",
        ("PUT", "/account/face-reference"): "upload",
        ("POST", "/sessions/s1/events"): "events",
        ("PATCH", "/sessions/s1/answers"): "autosave",
        ("POST", "/auth/refresh"): "refresh",
        ("POST", "/admin/users"): "admin",
        ("DELETE", "/admin/groups/g1"): "admin",
        ("POST", "/policies/p1/activate"): "admin",
        ("POST", "/integrations/platonus/sync"): "admin",
    }
    for (method, path), group in cases.items():
        matched = match_route_limit(method, path)
        assert matched is not None and matched[0].name == group, (method, path)
    assert match_route_limit("GET", "/admin/users") is None
    assert match_route_limit("POST", "/sessions/s1/heartbeat") is None
    assert match_route_limit("POST", "/auth/login") is None


@pytest.mark.usefixtures("tight_limits")
def test_event_ingestion_is_limited_per_session(
    client: TestClient, student_tokens: dict[str, str]
) -> None:
    def send(session_id: str) -> int:
        return client.post(
            f"/api/v1/sessions/{session_id}/events",
            headers=bearer(student_tokens),
            json={"events": []},
        ).status_code

    assert send("session-1") != 429
    assert send("session-1") != 429
    blocked = client.post(
        "/api/v1/sessions/session-1/events", headers=bearer(student_tokens), json={"events": []}
    )
    assert blocked.status_code == 429
    assert blocked.json()["detail"]["code"] == "RATE_LIMITED"
    assert 1 <= int(blocked.headers["Retry-After"]) <= 60
    assert blocked.headers.get("x-correlation-id")
    # Другая сессия считается отдельно.
    assert send("session-2") != 429


@pytest.mark.usefixtures("tight_limits")
def test_admin_writes_and_uploads_are_limited_per_user(
    client: TestClient, admin_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    statuses = [
        client.post(
            "/api/v1/admin/groups", headers=bearer(admin_tokens), json={"name": f"G{i}"}
        ).status_code
        for i in range(3)
    ]
    assert statuses == [201, 201, 429]
    # Чтение admin API не ограничивается этой группой; другой пользователь — свой счётчик.
    assert client.get("/api/v1/admin/groups", headers=bearer(admin_tokens)).status_code == 200
    teacher = login(client, "teacher-a@example.edu")
    assert (
        client.post("/api/v1/admin/groups", headers=bearer(teacher), json={"name": "T"}).status_code
        == 201
    )
    uploads = [
        client.put(
            "/api/v1/sessions/unknown/identity-check",
            headers={**bearer(student_tokens), "Content-Type": "image/jpeg"},
            content=b"\xff\xd8\xff",
        ).status_code
        for _ in range(3)
    ]
    assert uploads[:2] != [429, 429] and uploads[2] == 429


@pytest.mark.usefixtures("tight_limits")
def test_refresh_is_limited_per_ip_and_cookie(client: TestClient) -> None:
    login(client, "student-a@example.edu")
    headers = {"X-Requested-With": "XMLHttpRequest"}
    first = client.post("/api/v1/auth/refresh", headers=headers)
    assert first.status_code == 200
    # Cookie сменился после ротации — новый ключ; повтор с тем же cookie исчерпывает лимит.
    cookie = client.cookies.get("proctoring_refresh")
    replays = [
        client.post(
            "/api/v1/auth/refresh",
            headers={**headers, "Cookie": f"proctoring_refresh={cookie}"},
        ).status_code
        for _ in range(3)
    ]
    assert replays[-1] == 429


def test_login_ip_limit_counts_only_failures(
    client: TestClient, rate_limiter: MemoryRateLimiter, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(get_settings(), "login_ip_rate_limit_per_minute", 3)
    # Успешные входы из одного NAT-адреса не расходуют IP-лимит.
    for email in ("student-a@example.edu", "student-a2@example.edu", "teacher-a@example.edu"):
        assert post_login(client, email).status_code == 200
        assert post_login(client, email).status_code == 200
    for email in ("x1@example.edu", "x2@example.edu", "x3@example.edu"):
        assert post_login(client, email, "wrong-password").status_code == 401
    blocked = post_login(client, "proctor-a@example.edu", PASSWORD)
    assert blocked.status_code == 429
    assert blocked.json()["detail"]["code"] == "RATE_LIMITED"
    assert any(key.startswith("login:ip:") for key in rate_limiter._counters)  # noqa: SLF001
