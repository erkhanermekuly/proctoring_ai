"""Пароли и состояние учётной записи: смена пароля, временный пароль, блокировка, последний
администратор, отключённая организация, last_login_at."""

import asyncio

from fastapi.testclient import TestClient
from sqlalchemy import event, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import Organization
from app.password_policy import password_problems
from tests.conftest import PASSWORD, bearer, login
from tests.helpers_accounts import STRONG_PASSWORD, audit_actions, create_user, post_login


def test_password_policy_reasons() -> None:
    assert "TOO_SHORT" in password_problems("short", None)
    # Шести символов достаточно, но частые короткие пароли по-прежнему отклоняются.
    assert password_problems("kx7m2p", None) == []
    assert password_problems("123456", None) == ["TOO_COMMON"]
    assert password_problems("qwerty", None) == ["TOO_COMMON"]
    assert "CONTAINS_EMAIL" in password_problems("ivan.petrov-2026!", "ivan.petrov@example.edu")
    assert "TOO_COMMON" in password_problems("Password2026!", "a@example.edu")
    assert "TOO_COMMON" in password_problems("123456789012", None)
    assert "TOO_LONG" in password_problems("x" * 129 + "Aa1!", None)
    assert password_problems(STRONG_PASSWORD, "student@example.edu") == []


def test_change_password_issues_new_tokens_and_ends_other_sessions(client: TestClient) -> None:
    other_device = login(client, "student-a@example.edu")
    other_cookie = client.cookies.get("proctoring_refresh")
    current = login(client, "student-a@example.edu")
    weak = client.post(
        "/api/v1/account/password",
        headers=bearer(current),
        json={"current_password": PASSWORD, "new_password": "student-a-2026"},
    )
    assert weak.status_code == 422
    assert weak.json()["detail"]["code"] == "PASSWORD_TOO_WEAK"
    assert "CONTAINS_EMAIL" in weak.json()["detail"]["reasons"]
    wrong = client.post(
        "/api/v1/account/password",
        headers=bearer(current),
        json={"current_password": "wrong-password", "new_password": STRONG_PASSWORD},
    )
    # 422: неверное поле, сессия пользователя при этом не теряется.
    assert wrong.status_code == 422
    assert wrong.json()["detail"]["code"] == "CURRENT_PASSWORD_INVALID"
    assert client.get("/api/v1/auth/me", headers=bearer(current)).status_code == 200
    reused = client.post(
        "/api/v1/account/password",
        headers=bearer(current),
        json={"current_password": PASSWORD, "new_password": PASSWORD},
    )
    assert reused.json()["detail"]["code"] == "PASSWORD_REUSED"

    changed = client.post(
        "/api/v1/account/password",
        headers=bearer(current),
        json={"current_password": PASSWORD, "new_password": STRONG_PASSWORD},
    )
    assert changed.status_code == 200, changed.text
    fresh = changed.json()
    assert "refresh_token" not in fresh
    assert client.get("/api/v1/auth/me", headers=bearer(fresh)).status_code == 200
    # Прежние access-токены (оба устройства) и refresh-семья другого устройства отозваны.
    assert client.get("/api/v1/auth/me", headers=bearer(current)).status_code == 401
    assert client.get("/api/v1/auth/me", headers=bearer(other_device)).status_code == 401
    refused = client.post("/api/v1/auth/refresh", json={"refresh_token": other_cookie})
    assert refused.status_code == 401
    assert post_login(client, "student-a@example.edu").status_code == 401
    assert post_login(client, "student-a@example.edu", STRONG_PASSWORD).status_code == 200


def test_admin_reset_forces_password_change_before_anything_else(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    student = login(client, "student-a@example.edu")
    reset = client.post(
        "/api/v1/admin/users/student-a/password-reset", headers=bearer(admin_tokens)
    )
    assert reset.status_code == 200, reset.text
    temporary = reset.json()["temporary_password"]
    assert len(temporary) >= 16
    # Сеансы пользователя завершены сразу.
    assert client.get("/api/v1/auth/me", headers=bearer(student)).status_code == 401
    tokens = post_login(client, "student-a@example.edu", temporary).json()
    assert tokens["setup_required"] == "PASSWORD_CHANGE_REQUIRED"
    me = client.get("/api/v1/auth/me", headers=bearer(tokens))
    assert me.status_code == 200 and me.json()["must_change_password"] is True
    blocked = client.get("/api/v1/me/assignments", headers=bearer(tokens))
    assert blocked.status_code == 403
    assert blocked.json()["detail"]["code"] == "PASSWORD_CHANGE_REQUIRED"
    # Временный пароль только что введён при входе — повторно его не спрашиваем.
    changed = client.post(
        "/api/v1/account/password",
        headers=bearer(tokens),
        json={"new_password": STRONG_PASSWORD},
    )
    assert changed.status_code == 200, changed.text
    fresh = changed.json()
    assert fresh["setup_required"] is None
    assert client.get("/api/v1/me/assignments", headers=bearer(fresh)).status_code == 200
    assert (
        client.get("/api/v1/auth/me", headers=bearer(fresh)).json()["must_change_password"] is False
    )
    # После смены режим обычный: без текущего пароля сменить его уже нельзя.
    again = client.post(
        "/api/v1/account/password",
        headers=bearer(fresh),
        json={"new_password": "another-strong-password-2026"},
    )
    assert again.status_code == 422, again.text
    assert again.json()["detail"]["code"] == "CURRENT_PASSWORD_INVALID"
    actions = audit_actions(client, admin_tokens)
    assert "user.password_reset" in actions and "account.password_changed" in actions
    assert temporary not in str(
        client.get("/api/v1/admin/audit-logs?limit=200", headers=bearer(admin_tokens)).json()
    )


def test_disable_and_enable_user(client: TestClient, admin_tokens: dict[str, str]) -> None:
    student = login(client, "student-a@example.edu")
    cookie = client.cookies.get("proctoring_refresh")
    disabled = client.post("/api/v1/admin/users/student-a/disable", headers=bearer(admin_tokens))
    assert disabled.status_code == 200 and disabled.json()["status"] == "DISABLED"
    assert client.get("/api/v1/auth/me", headers=bearer(student)).status_code == 401
    assert client.post("/api/v1/auth/refresh", json={"refresh_token": cookie}).status_code == 401
    assert post_login(client, "student-a@example.edu").status_code == 401
    enabled = client.post("/api/v1/admin/users/student-a/enable", headers=bearer(admin_tokens))
    assert enabled.status_code == 200 and enabled.json()["status"] == "ACTIVE"
    assert post_login(client, "student-a@example.edu").status_code == 200
    teacher = login(client, "teacher-a@example.edu")
    forbidden = client.post("/api/v1/admin/users/student-a/disable", headers=bearer(teacher))
    assert forbidden.status_code == 403


def test_last_active_administrator_is_protected(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    self_disable = client.post("/api/v1/admin/users/admin-a/disable", headers=bearer(admin_tokens))
    assert self_disable.status_code == 409
    assert self_disable.json()["detail"]["code"] == "CANNOT_DISABLE_SELF"
    demote = client.put(
        "/api/v1/admin/users/admin-a/roles",
        headers=bearer(admin_tokens),
        json={"role_codes": ["TEACHER"]},
    )
    assert demote.status_code == 409
    assert demote.json()["detail"]["code"] == "LAST_ADMINISTRATOR"
    patch = client.patch(
        "/api/v1/admin/users/admin-a",
        headers=bearer(admin_tokens),
        json={"role_codes": ["EXAM_COMMITTEE"]},
    )
    assert patch.status_code == 409

    second = create_user(client, admin_tokens, "second.admin@example.edu", "ADMINISTRATOR")
    demoted = client.put(
        "/api/v1/admin/users/admin-a/roles",
        headers=bearer(admin_tokens),
        json={"role_codes": ["TEACHER"]},
    )
    assert demoted.status_code == 200, demoted.text
    # Роль снята: прежний access-токен недействителен, второй администратор — последний.
    assert client.get("/api/v1/auth/me", headers=bearer(admin_tokens)).status_code == 401
    assert second["roles"][0]["code"] == "ADMINISTRATOR"


def test_disabled_organization_blocks_tokens_and_refresh(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    tokens = login(client, "student-a@example.edu")
    cookie = client.cookies.get("proctoring_refresh")

    async def disable_organization() -> None:
        async with session_factory() as db:
            await db.execute(
                update(Organization).where(Organization.id == "org-a").values(is_active=False)
            )
            await db.commit()

    asyncio.run(disable_organization())
    assert client.get("/api/v1/auth/me", headers=bearer(tokens)).status_code == 401
    assert client.post("/api/v1/auth/refresh", json={"refresh_token": cookie}).status_code == 401


def test_patch_user_updates_profile_and_audits(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    patched = client.patch(
        "/api/v1/admin/users/student-a2",
        headers=bearer(admin_tokens),
        json={"full_name": "Айгерим  Сапарова", "email": "A.Saparova@Example.edu"},
    )
    assert patched.status_code == 200, patched.text
    assert patched.json()["full_name"] == "Айгерим Сапарова"
    assert patched.json()["email"] == "a.saparova@example.edu"
    duplicate = client.patch(
        "/api/v1/admin/users/student-a2",
        headers=bearer(admin_tokens),
        json={"email": "student-a@example.edu"},
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["detail"]["code"] == "USER_EXISTS"
    logs = client.get(
        "/api/v1/admin/audit-logs",
        headers=bearer(admin_tokens),
        params={"action": "user.updated", "object_id": "student-a2"},
    )
    assert logs.headers["X-Total-Count"] == "1"
    assert logs.json()[0]["old_values"]["email"] == "student-a2@example.edu"


def test_weak_password_is_rejected_on_user_creation(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    response = client.post(
        "/api/v1/admin/users",
        headers=bearer(admin_tokens),
        json={
            "email": "weak@example.edu",
            "full_name": "Weak Password",
            "password": "Password2026",
            "role_codes": ["STUDENT"],
        },
    )
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "PASSWORD_TOO_WEAK"


def test_principal_is_loaded_with_a_single_query(
    client: TestClient, session_factory: async_sessionmaker[AsyncSession]
) -> None:
    """A3 «горячие пути»: пользователь, организация, роли и права — одним SQL-запросом."""
    tokens = login(client, "admin@example.edu")
    statements: list[str] = []
    engine = session_factory.kw["bind"].sync_engine

    def record(conn, cursor, statement, parameters, context, executemany):  # noqa: ANN001, ARG001
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", record)
    try:
        response = client.get("/api/v1/policies", headers=bearer(tokens))
    finally:
        event.remove(engine, "before_cursor_execute", record)
    assert response.status_code == 200
    principal_queries = [sql for sql in statements if "FROM users" in sql]
    assert len(principal_queries) == 1, principal_queries
    assert "organizations" in principal_queries[0] and "role_permissions" in principal_queries[0]


def test_dev_admin_can_choose_short_password(client, monkeypatch, admin_tokens):
    from app.config import get_settings

    cfg = get_settings()
    monkeypatch.setattr(cfg, "dev_admin_user_id", "admin-a")
    headers = bearer(admin_tokens)
    assert client.get("/api/v1/auth/me", headers=headers).json()["relaxed_dev_password"]
    path = "/api/v1/account/password"

    def change(old, new):
        return client.post(
            path, headers=headers, json={"current_password": old, "new_password": new}
        )

    assert change(PASSWORD, "").status_code == 422
    assert change("wrong", "1").status_code == 422
    monkeypatch.setattr(cfg, "app_env", "production")
    assert change(PASSWORD, "1").status_code == 422
    monkeypatch.setattr(cfg, "app_env", "development")
    assert change(PASSWORD, "1").status_code == 200
    headers = bearer(post_login(client, "admin@example.edu", "1").json())
    assert change("1", "123456").status_code == 200
