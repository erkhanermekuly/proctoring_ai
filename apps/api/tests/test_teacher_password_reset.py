"""Новый временный пароль студенту от преподавателя и срок действия временных паролей."""

from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.config import get_settings
from app.models import User
from tests.conftest import bearer
from tests.helpers_accounts import STRONG_PASSWORD, post_login
from tests.helpers_delivery import run_db
from tests.test_teacher_groups import create_group


def reset_url(group_id: str, user_id: str) -> str:
    return f"/api/v1/admin/groups/{group_id}/members/{user_id}/password-reset"


def add_members(client: TestClient, tokens: dict[str, str], group_id: str, *ids: str) -> None:
    added = client.post(
        f"/api/v1/admin/groups/{group_id}/members",
        headers=bearer(tokens),
        json={"user_ids": list(ids)},
    )
    assert added.status_code == 200, added.text


def test_teacher_issues_new_password_to_own_student(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    group_id = create_group(client, teacher_tokens, "ИС-31")["id"]
    created = client.post(
        f"/api/v1/admin/groups/{group_id}/students",
        headers=bearer(teacher_tokens),
        json={"email": "lost@example.edu", "full_name": "Потерявший Пароль"},
    ).json()
    first = created["temporary_password"]
    assert created["expires_at"] is not None
    student_session = post_login(client, "lost@example.edu", first).json()

    members = client.get(
        f"/api/v1/admin/groups/{group_id}/members", headers=bearer(teacher_tokens)
    ).json()["items"]
    # Владелец группы видит, что студент ещё не сменил выданный пароль.
    assert members[0]["must_change_password"] is True
    assert members[0]["temporary_password_expires_at"] is not None

    reset = client.post(reset_url(group_id, created["user_id"]), headers=bearer(teacher_tokens))
    assert reset.status_code == 200, reset.text
    body = reset.json()
    assert body["temporary_password"] != first and body["must_change_password"] is True
    expires_at = datetime.fromisoformat(body["expires_at"])
    days = get_settings().temporary_password_ttl_days
    assert timedelta(days=days - 1) < expires_at - datetime.now(UTC) <= timedelta(days=days)

    # Прежний пароль и прежние сеансы больше не действуют.
    assert post_login(client, "lost@example.edu", first).status_code == 401
    me = client.get(
        "/api/v1/auth/me",
        headers={"Authorization": f"Bearer {student_session['access_token']}"},
    )
    assert me.status_code == 401
    login = post_login(client, "lost@example.edu", body["temporary_password"])
    assert login.status_code == 200, login.text
    assert login.json()["setup_required"] == "PASSWORD_CHANGE_REQUIRED"
    tokens = login.json()
    changed = client.post(
        "/api/v1/account/password",
        headers=bearer(tokens),
        json={"new_password": STRONG_PASSWORD},
    )
    assert changed.status_code == 200, changed.text
    members = client.get(
        f"/api/v1/admin/groups/{group_id}/members", headers=bearer(teacher_tokens)
    ).json()["items"]
    assert members[0]["must_change_password"] is False
    assert members[0]["temporary_password_expires_at"] is None


def test_teacher_password_reset_is_limited_to_own_students(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    group_id = create_group(client, teacher_tokens, "ИС-32")["id"]
    add_members(client, teacher_tokens, group_id, "student-a")
    # Чужая группа: изменять нельзя.
    foreign = client.post(reset_url(group_id, "student-a"), headers=bearer(other_teacher_tokens))
    assert foreign.status_code == 403
    assert foreign.json()["detail"]["code"] == "GROUP_MANAGE_FORBIDDEN"
    # Студент не из этой группы.
    outsider = client.post(reset_url(group_id, "student-a2"), headers=bearer(teacher_tokens))
    assert outsider.status_code == 404
    assert outsider.json()["detail"]["code"] == "MEMBER_NOT_FOUND"
    # Сотрудник, добавленный в группу администратором, — не через преподавателя.
    add_members(client, admin_tokens, group_id, "teacher-a2")
    staff = client.post(reset_url(group_id, "teacher-a2"), headers=bearer(teacher_tokens))
    assert staff.status_code == 403 and staff.json()["detail"]["code"] == "USER_NOT_STUDENT"
    # Заблокированному студенту пароль не выдаётся.
    disabled = client.post("/api/v1/admin/users/student-a/disable", headers=bearer(admin_tokens))
    assert disabled.status_code == 200, disabled.text
    blocked = client.post(reset_url(group_id, "student-a"), headers=bearer(teacher_tokens))
    assert blocked.status_code == 409 and blocked.json()["detail"]["code"] == "USER_NOT_ACTIVE"


def test_expired_temporary_password_is_rejected_at_login(
    client: TestClient,
    teacher_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    group_id = create_group(client, teacher_tokens, "ИС-33")["id"]
    created = client.post(
        f"/api/v1/admin/groups/{group_id}/students",
        headers=bearer(teacher_tokens),
        json={"email": "late@example.edu", "full_name": "Опоздавший Студент"},
    ).json()
    run_db(
        session_factory,
        update(User)
        .where(User.id == created["user_id"])
        .values(temporary_password_expires_at=datetime.now(UTC) - timedelta(minutes=1)),
    )
    expired = post_login(client, "late@example.edu", created["temporary_password"])
    assert expired.status_code == 401
    assert expired.json()["detail"]["code"] == "TEMPORARY_PASSWORD_EXPIRED"
    # Неверный пароль по-прежнему неотличим от несуществующей учётной записи.
    wrong = post_login(client, "late@example.edu", "Wrong-password-123")
    assert (
        wrong.status_code == 401 and wrong.json()["detail"] == "Invalid authentication credentials"
    )

    # Новый пароль от преподавателя снова действует.
    reset = client.post(
        reset_url(group_id, created["user_id"]), headers=bearer(teacher_tokens)
    ).json()
    assert post_login(client, "late@example.edu", reset["temporary_password"]).status_code == 200


def test_zero_ttl_means_no_expiry(
    client: TestClient, teacher_tokens: dict[str, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(get_settings(), "temporary_password_ttl_days", 0)
    group_id = create_group(client, teacher_tokens, "ИС-34")["id"]
    created = client.post(
        f"/api/v1/admin/groups/{group_id}/students",
        headers=bearer(teacher_tokens),
        json={"email": "forever@example.edu", "full_name": "Бессрочный Пароль"},
    ).json()
    assert created["expires_at"] is None
