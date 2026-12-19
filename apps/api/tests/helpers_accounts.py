"""Помощники тестов домена «учётные записи»: MFA, пароли, пользователи."""

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient

import app.dependencies as dependencies
import app.mfa as mfa_module
from app.mfa import current_step, totp_code
from tests.conftest import PASSWORD, bearer

STRONG_PASSWORD = "Violet-Harbor-Lantern-42"


@pytest.fixture
def mfa_enforced(monkeypatch: pytest.MonkeyPatch) -> None:
    """Включает требование MFA для ADMINISTRATOR и EXAM_COMMITTEE (как в production).

    Подменяется функция, а не объект настроек: на MySQL фикстура базы пересоздаёт настройки
    (alembic), и изменённый атрибут потерялся бы."""
    monkeypatch.setattr(
        dependencies,
        "mfa_required_role_codes",
        lambda profile=None: frozenset({"ADMINISTRATOR", "EXAM_COMMITTEE"}),
    )


class MfaClock:
    """Управляемое время TOTP: каждый новый код — в следующем 30-секундном шаге."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.timestamp = float(current_step() * 30 + 1)
        monkeypatch.setattr(mfa_module, "now_timestamp", lambda: self.timestamp)

    def advance(self, steps: int = 1) -> None:
        self.timestamp += 30 * steps

    def code(self, secret: str) -> str:
        return totp_code(secret, current_step(self.timestamp))


@pytest.fixture
def mfa_clock(monkeypatch: pytest.MonkeyPatch) -> Iterator[MfaClock]:
    yield MfaClock(monkeypatch)


def post_login(
    client: TestClient, email: str, password: str = PASSWORD, organization: str = "university-a"
):  # noqa: ANN201
    return client.post(
        "/api/v1/auth/login",
        json={"organization_slug": organization, "email": email, "password": password},
    )


def enroll_mfa(
    client: TestClient, tokens: dict[str, str], clock: MfaClock
) -> tuple[str, list[str]]:
    """Подключает MFA текущему пользователю; возвращает (секрет, коды восстановления)."""
    setup = client.post("/api/v1/account/mfa/setup", headers=bearer(tokens))
    assert setup.status_code == 200, setup.text
    secret = setup.json()["secret"]
    enabled = client.post(
        "/api/v1/account/mfa/enable", headers=bearer(tokens), json={"code": clock.code(secret)}
    )
    assert enabled.status_code == 200, enabled.text
    clock.advance()
    return secret, enabled.json()["recovery_codes"]


def create_user(
    client: TestClient,
    admin_tokens: dict[str, str],
    email: str,
    role: str = "STUDENT",
    *,
    password: str = STRONG_PASSWORD,
    must_change_password: bool = True,
) -> dict:
    response = client.post(
        "/api/v1/admin/users",
        headers=bearer(admin_tokens),
        json={
            "email": email,
            "full_name": email.split("@")[0].replace(".", " ").title(),
            "password": password,
            "role_codes": [role],
            "must_change_password": must_change_password,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()


def audit_actions(client: TestClient, admin_tokens: dict[str, str], **params: str) -> list[str]:
    response = client.get(
        "/api/v1/admin/audit-logs", headers=bearer(admin_tokens), params={"limit": 200, **params}
    )
    assert response.status_code == 200, response.text
    return [item["action"] for item in response.json()]
