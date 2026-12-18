from fastapi.testclient import TestClient

from tests.conftest import bearer

REFRESH_COOKIE = "proctoring_refresh"


def test_login_returns_identity_and_creates_audit(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    me = client.get("/api/v1/auth/me", headers=bearer(admin_tokens))
    assert me.status_code == 200
    assert me.json()["organization_id"] == "org-a"
    assert me.json()["roles"][0]["code"] == "ADMINISTRATOR"
    assert me.json()["last_login_at"] is not None
    assert me.json()["must_change_password"] is False
    assert me.json()["mfa_enabled"] is False

    logs = client.get("/api/v1/admin/audit-logs", headers=bearer(admin_tokens))
    assert logs.status_code == 200
    assert logs.json()[0]["action"] == "auth.login_succeeded"
    assert logs.json()[0]["actor_name"] == "Admin A"
    assert logs.json()[0]["actor_email"] == "admin@example.edu"
    assert "password" not in str(logs.json()).lower()


def test_refresh_rotation_rejects_reuse(client: TestClient, admin_tokens: dict[str, str]) -> None:
    # Refresh-токен только в HttpOnly cookie, в JSON его нет.
    assert "refresh_token" not in admin_tokens
    first_refresh = client.cookies.get(REFRESH_COOKIE)
    assert first_refresh
    rotated = client.post("/api/v1/auth/refresh", json={"refresh_token": first_refresh})
    assert rotated.status_code == 200
    assert "refresh_token" not in rotated.json()
    second_refresh = client.cookies.get(REFRESH_COOKIE)
    assert second_refresh and second_refresh != first_refresh

    replay = client.post("/api/v1/auth/refresh", json={"refresh_token": first_refresh})
    assert replay.status_code == 401

    family_revoked = client.post("/api/v1/auth/refresh", json={"refresh_token": second_refresh})
    assert family_revoked.status_code == 401


def test_refresh_token_length_is_bounded(client: TestClient) -> None:
    response = client.post("/api/v1/auth/refresh", json={"refresh_token": "x" * 5000})
    assert response.status_code == 422


def test_admin_cannot_change_user_from_another_tenant(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    response = client.put(
        "/api/v1/admin/users/student-b/roles",
        headers=bearer(admin_tokens),
        json={"role_codes": ["STUDENT"]},
    )
    assert response.status_code == 404


def test_role_change_invalidates_existing_access_token(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    created = client.post(
        "/api/v1/admin/users",
        headers=bearer(admin_tokens),
        json={
            "email": "new.student@example.edu",
            "full_name": "New Student",
            "password": "a-secure-password-123",
            "role_codes": ["STUDENT"],
        },
    )
    assert created.status_code == 201
    assert created.json()["must_change_password"] is True
    login = client.post(
        "/api/v1/auth/login",
        json={
            "organization_slug": "university-a",
            "email": "new.student@example.edu",
            "password": "a-secure-password-123",
        },
    )
    assert login.status_code == 200

    updated = client.put(
        f"/api/v1/admin/users/{created.json()['id']}/roles",
        headers=bearer(admin_tokens),
        json={"role_codes": ["STUDENT"]},
    )
    assert updated.status_code == 200

    stale_token = client.get("/api/v1/auth/me", headers=bearer(login.json()))
    assert stale_token.status_code == 401


def test_personal_admin_shortcut(client, monkeypatch):
    from app.config import get_settings
    from tests.conftest import PASSWORD

    cfg = get_settings()

    def attempt(email, password=PASSWORD):
        return client.post(
            "/api/v1/auth/login",
            json={
                "organization_slug": "university-a",
                "email": email,
                "password": password,
                "dev_admin": True,
            },
        )

    assert attempt("admin@example.edu").status_code == 401
    monkeypatch.setattr(cfg, "dev_admin_user_id", "admin-a")
    assert attempt("admin@example.edu", "wrong").status_code == 401
    assert attempt("teacher-a@example.edu").status_code == 401
    result = attempt("admin@example.edu")
    assert result.status_code == 200
    assert client.get("/api/v1/auth/me", headers=bearer(result.json())).json()["id"] == "admin-a"
