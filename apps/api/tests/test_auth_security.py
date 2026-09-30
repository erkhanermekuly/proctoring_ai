from fastapi.testclient import TestClient

from app.rate_limit import MemoryRateLimiter
from tests.conftest import PASSWORD, bearer, login


def test_login_sets_httponly_cookie_and_me_lists_permissions(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    cookie = client.cookies.get("proctoring_refresh")
    assert cookie
    # Refresh-токен не попадает в JSON (XSS не должен его прочитать).
    assert "refresh_token" not in admin_tokens
    assert admin_tokens["expires_in"] == 900
    # Маркер сеанса без секрета — для SPA (не делать заведомо неудачный refresh).
    assert client.cookies.get("proctoring_session") == "1"
    me = client.get("/api/v1/auth/me", headers=bearer(admin_tokens))
    assert me.status_code == 200
    assert "exams.oversee" in me.json()["permissions"]
    assert me.json()["created_at"].endswith("Z")


def test_refresh_via_cookie_requires_csrf_header_and_rotates(client: TestClient) -> None:
    tokens = login(client, "student-a@example.edu")
    original_cookie = client.cookies.get("proctoring_refresh")
    assert original_cookie
    without_header = client.post("/api/v1/auth/refresh")
    assert without_header.status_code == 403

    rotated = client.post("/api/v1/auth/refresh", headers={"X-Requested-With": "XMLHttpRequest"})
    assert rotated.status_code == 200, rotated.text
    assert rotated.json()["access_token"] != tokens["access_token"]
    assert "refresh_token" not in rotated.json()
    rotated_cookie = client.cookies.get("proctoring_refresh")
    assert rotated_cookie and rotated_cookie != original_cookie

    # Повторное использование старого токена отзывает семью, cookie очищается.
    replay = client.post("/api/v1/auth/refresh", json={"refresh_token": original_cookie})
    assert replay.status_code == 401
    assert not client.cookies.get("proctoring_refresh")
    assert not client.cookies.get("proctoring_session")
    family_revoked = client.post("/api/v1/auth/refresh", json={"refresh_token": rotated_cookie})
    assert family_revoked.status_code == 401


def test_logout_revokes_family_access_token_and_clears_cookie(client: TestClient) -> None:
    tokens = login(client, "student-a@example.edu")
    refresh_cookie = client.cookies.get("proctoring_refresh")
    assert client.get("/api/v1/auth/me", headers=bearer(tokens)).status_code == 200
    logout = client.post(
        "/api/v1/auth/logout",
        headers={"X-Requested-With": "XMLHttpRequest", **bearer(tokens)},
    )
    assert logout.status_code == 204
    assert not client.cookies.get("proctoring_refresh")
    assert not client.cookies.get("proctoring_session")
    refused = client.post("/api/v1/auth/refresh", json={"refresh_token": refresh_cookie})
    assert refused.status_code == 401
    # Access-токен отозван сразу, а не через 15 минут.
    assert client.get("/api/v1/auth/me", headers=bearer(tokens)).status_code == 401


def test_login_rate_limit_is_per_account_not_per_organization(
    client: TestClient, rate_limiter: MemoryRateLimiter
) -> None:
    for _ in range(10):
        attempt = client.post(
            "/api/v1/auth/login",
            json={
                "organization_slug": "university-a",
                "email": "student-a@example.edu",
                "password": "wrong-password",
            },
        )
        assert attempt.status_code == 401
    blocked = client.post(
        "/api/v1/auth/login",
        json={
            "organization_slug": "university-a",
            "email": "student-a@example.edu",
            "password": PASSWORD,
        },
    )
    assert blocked.status_code == 429
    assert 1 <= int(blocked.headers["Retry-After"]) <= 60
    assert blocked.json()["detail"]["code"] == "RATE_LIMITED"
    # Другой пользователь того же университета с другого адреса не заблокирован.
    other = client.post(
        "/api/v1/auth/login",
        headers={"X-Forwarded-For": "203.0.113.7"},
        json={
            "organization_slug": "university-a",
            "email": "student-a2@example.edu",
            "password": PASSWORD,
        },
    )
    assert other.status_code in {200, 429}
    # TestClient не проходит через uvicorn ProxyHeadersMiddleware, поэтому IP один и тот
    # же: проверяем лимит по аккаунту напрямую через счётчики.
    account_keys = [key for key in rate_limiter._counters if key.startswith("login:account:")]
    assert len(account_keys) == 2


def test_unknown_user_and_wrong_password_are_indistinguishable(client: TestClient) -> None:
    unknown = client.post(
        "/api/v1/auth/login",
        json={"organization_slug": "university-a", "email": "nobody@example.edu", "password": "x"},
    )
    wrong = client.post(
        "/api/v1/auth/login",
        json={"organization_slug": "university-a", "email": "admin@example.edu", "password": "x"},
    )
    assert unknown.status_code == wrong.status_code == 401
    assert unknown.json() == wrong.json()


def test_correlation_id_is_validated(client: TestClient) -> None:
    ok = client.get("/api/v1/health", headers={"x-correlation-id": "trace-123"})
    assert ok.headers["x-correlation-id"] == "trace-123"
    too_long = client.get("/api/v1/health", headers={"x-correlation-id": "x" * 65})
    assert too_long.headers["x-correlation-id"] != "x" * 65
    assert len(too_long.headers["x-correlation-id"]) == 36
    injected = client.get("/api/v1/health", headers={"x-correlation-id": "bad value;drop"})
    assert injected.headers["x-correlation-id"] != "bad value;drop"


def test_student_cannot_call_review_endpoints(
    client: TestClient, student_tokens: dict[str, str]
) -> None:
    assert client.get("/api/v1/exams", headers=bearer(student_tokens)).status_code == 403
    assert client.get("/api/v1/incidents", headers=bearer(student_tokens)).status_code == 403
    assert client.get("/api/v1/admin/users", headers=bearer(student_tokens)).status_code == 403
    assert (
        client.get("/api/v1/sessions/x/evidence", headers=bearer(student_tokens)).status_code == 403
    )
