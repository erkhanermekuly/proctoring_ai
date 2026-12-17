"""Группы, членство, фильтры списка пользователей и импорт из CSV."""

from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers_accounts import STRONG_PASSWORD, audit_actions, post_login

CSV_HEADERS = {"Content-Type": "text/csv; charset=utf-8"}


def test_groups_crud_membership_and_filters(
    client: TestClient, admin_tokens: dict[str, str], teacher_tokens: dict[str, str]
) -> None:
    created = client.post(
        "/api/v1/admin/groups", headers=bearer(admin_tokens), json={"name": "ИС-21", "code": "IS21"}
    )
    assert created.status_code == 201, created.text
    group_id = created.json()["id"]
    duplicate = client.post(
        "/api/v1/admin/groups", headers=bearer(admin_tokens), json={"name": "ИС-21"}
    )
    assert duplicate.status_code == 409 and duplicate.json()["detail"]["code"] == "GROUP_EXISTS"
    # Преподаватель читает группы (назначение экзамена), но группу администрации не изменяет.
    assert client.get("/api/v1/admin/groups", headers=bearer(teacher_tokens)).status_code == 200
    forbidden = client.patch(
        f"/api/v1/admin/groups/{group_id}", headers=bearer(teacher_tokens), json={"name": "Hack"}
    )
    assert forbidden.status_code == 403

    added = client.post(
        f"/api/v1/admin/groups/{group_id}/members",
        headers=bearer(admin_tokens),
        json={"user_ids": ["student-a", "student-a2", "student-a"]},
    )
    assert added.status_code == 200, added.text
    assert added.json() == {
        "group_id": group_id,
        "added": 2,
        "already_members": 0,
        "member_count": 2,
    }
    again = client.post(
        f"/api/v1/admin/groups/{group_id}/members",
        headers=bearer(admin_tokens),
        json={"user_ids": ["student-a"]},
    )
    assert again.json()["added"] == 0 and again.json()["already_members"] == 1
    foreign = client.post(
        f"/api/v1/admin/groups/{group_id}/members",
        headers=bearer(admin_tokens),
        json={"user_ids": ["student-b"]},
    )
    assert foreign.status_code == 422

    by_group = client.get(
        f"/api/v1/admin/users?group_id={group_id}", headers=bearer(admin_tokens)
    ).json()
    assert by_group["total"] == 2
    assert by_group["items"][0]["groups"] == [{"id": group_id, "name": "ИС-21"}]
    members = client.get(
        f"/api/v1/admin/groups/{group_id}/members", headers=bearer(teacher_tokens)
    ).json()
    assert {item["id"] for item in members["items"]} == {"student-a", "student-a2"}
    listed = client.get("/api/v1/admin/groups?q=is21", headers=bearer(admin_tokens)).json()
    assert listed["items"][0]["member_count"] == 2

    removed = client.delete(
        f"/api/v1/admin/groups/{group_id}/members/student-a", headers=bearer(admin_tokens)
    )
    assert removed.status_code == 204
    renamed = client.patch(
        f"/api/v1/admin/groups/{group_id}", headers=bearer(admin_tokens), json={"name": "ИС-21А"}
    )
    assert renamed.json()["name"] == "ИС-21А" and renamed.json()["member_count"] == 1
    deleted = client.delete(f"/api/v1/admin/groups/{group_id}", headers=bearer(admin_tokens))
    assert deleted.status_code == 204
    assert client.get("/api/v1/admin/groups", headers=bearer(admin_tokens)).json()["total"] == 0
    actions = audit_actions(client, admin_tokens, action="group.")
    assert {"group.created", "group.members_added", "group.deleted"} <= set(actions)


def test_user_list_filters_and_reader_minimization(
    client: TestClient, admin_tokens: dict[str, str], teacher_tokens: dict[str, str]
) -> None:
    client.post("/api/v1/admin/users/student-a2/disable", headers=bearer(admin_tokens))
    disabled = client.get(
        "/api/v1/admin/users?status=DISABLED", headers=bearer(admin_tokens)
    ).json()
    assert [item["id"] for item in disabled["items"]] == ["student-a2"]
    # Преподаватель: только активные пользователи учебных ролей, без полей состояния.
    reader = client.get("/api/v1/admin/users", headers=bearer(teacher_tokens)).json()
    ids = {item["id"] for item in reader["items"]}
    assert "student-a2" not in ids and "admin-a" not in ids and "committee-a" not in ids
    assert "student-a" in ids
    assert all(item["last_login_at"] is None for item in reader["items"])
    admins = client.get(
        "/api/v1/admin/users?role=ADMINISTRATOR", headers=bearer(teacher_tokens)
    ).json()
    assert admins["total"] == 0
    wildcard = client.get("/api/v1/admin/users?q=%25", headers=bearer(admin_tokens)).json()
    assert wildcard["total"] == 0


def test_csv_import_dry_run_then_real_import(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    csv_text = (
        "\ufeffemail;full_name;role;group;password\n"
        "new1@example.edu;Асель Нурланова;student;ИС-22;\n"
        "new2@example.edu;Bolat Seitkali;;ИС-22;" + STRONG_PASSWORD + "\n"
        "student-a@example.edu;Existing Student;STUDENT;ИС-22;\n"
        "not-an-email;Broken Row;STUDENT;;\n"
        "new1@example.edu;Duplicate;STUDENT;;\n"
        "new3@example.edu;Weak Password;STUDENT;;Password2026\n"
        "new4@example.edu;Unknown Role;WIZARD;;\n"
        "\n"
    )
    dry = client.post(
        "/api/v1/admin/users/import?dry_run=true",
        headers={**bearer(admin_tokens), **CSV_HEADERS},
        content=csv_text.encode(),
    )
    assert dry.status_code == 200, dry.text
    body = dry.json()
    assert body["dry_run"] is True and body["credentials"] == []
    assert (body["created"], body["skipped"], body["groups_created"]) == (2, 1, 1)
    assert body["memberships_added"] == 3
    codes = {(error["line"], error["code"]) for error in body["errors"]}
    assert codes == {
        (5, "EMAIL_INVALID"),
        (6, "DUPLICATE_IN_FILE"),
        (7, "PASSWORD_TOO_WEAK"),
        (8, "ROLE_UNKNOWN"),
    }
    assert client.get("/api/v1/admin/groups", headers=bearer(admin_tokens)).json()["total"] == 0

    real = client.post(
        "/api/v1/admin/users/import",
        headers={**bearer(admin_tokens), **CSV_HEADERS},
        content=csv_text.encode(),
    )
    assert real.status_code == 200, real.text
    result = real.json()
    assert result["created"] == 2
    # Учётные данные — только для сгенерированных паролей.
    assert [item["email"] for item in result["credentials"]] == ["new1@example.edu"]
    temporary = result["credentials"][0]["temporary_password"]
    tokens = post_login(client, "new1@example.edu", temporary).json()
    me = client.get("/api/v1/auth/me", headers=bearer(tokens)).json()
    assert me["must_change_password"] is True
    assert me["groups"][0]["name"] == "ИС-22"
    assert post_login(client, "new2@example.edu", STRONG_PASSWORD).status_code == 200
    group = client.get("/api/v1/admin/groups", headers=bearer(admin_tokens)).json()["items"][0]
    assert group["member_count"] == 3
    actions = audit_actions(client, admin_tokens)
    assert "users.imported" in actions
    assert temporary not in real.request.content.decode()
    # Повторный импорт идемпотентен: новые не создаются, членство не дублируется.
    replay = client.post(
        "/api/v1/admin/users/import",
        headers={**bearer(admin_tokens), **CSV_HEADERS},
        content=csv_text.encode(),
    ).json()
    assert (replay["created"], replay["skipped"], replay["memberships_added"]) == (0, 3, 0)


def test_csv_import_validation(client: TestClient, admin_tokens: dict[str, str]) -> None:
    headers = {**bearer(admin_tokens), **CSV_HEADERS}
    no_header = client.post(
        "/api/v1/admin/users/import", headers=headers, content=b"full_name\nOnly Name\n"
    )
    assert no_header.json()["errors"][0]["code"] == "CSV_HEADER_INVALID"
    latin1 = client.post(
        "/api/v1/admin/users/import",
        headers=headers,
        content="email,full_name\nx@example.edu,Ölçü\n".encode("latin-1"),
    )
    assert latin1.json()["errors"][0]["code"] == "CSV_ENCODING"
    wrong_type = client.post(
        "/api/v1/admin/users/import",
        headers={**bearer(admin_tokens), "Content-Type": "application/json"},
        content=b"{}",
    )
    assert wrong_type.status_code == 415
    too_large = client.post(
        "/api/v1/admin/users/import",
        headers=headers,
        content=b"email,full_name\n" + b"x" * 1_100_000,
    )
    assert too_large.status_code == 413
    teacher = login(client, "teacher-a@example.edu")
    forbidden = client.post(
        "/api/v1/admin/users/import",
        headers={**bearer(teacher), **CSV_HEADERS},
        content=b"email,full_name\n",
    )
    assert forbidden.status_code == 403
