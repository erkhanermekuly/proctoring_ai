"""Преподаватель ведёт свои группы: создание, студенты, импорт CSV; чужие группы — только чтение."""

from fastapi.testclient import TestClient

from tests.conftest import bearer
from tests.helpers import create_published_exam
from tests.helpers_accounts import STRONG_PASSWORD, post_login

CSV_HEADERS = {"Content-Type": "text/csv; charset=utf-8"}


def create_group(client: TestClient, tokens: dict[str, str], name: str) -> dict:
    response = client.post("/api/v1/admin/groups", headers=bearer(tokens), json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()


def test_teacher_manages_own_group(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    group = create_group(client, teacher_tokens, "ИС-22")
    assert group["owner_id"] == "teacher-a" and group["can_manage"] is True
    group_id = group["id"]

    added = client.post(
        f"/api/v1/admin/groups/{group_id}/members",
        headers=bearer(teacher_tokens),
        json={"user_ids": ["student-a", "student-a2"]},
    )
    assert added.status_code == 200, added.text
    assert added.json()["added"] == 2
    # В свою группу — только студенты: сотрудников преподаватель не добавляет.
    staff = client.post(
        f"/api/v1/admin/groups/{group_id}/members",
        headers=bearer(teacher_tokens),
        json={"user_ids": ["teacher-a2"]},
    )
    assert staff.status_code == 422 and staff.json()["detail"]["code"] == "USER_NOT_STUDENT"

    created = client.post(
        f"/api/v1/admin/groups/{group_id}/students",
        headers=bearer(teacher_tokens),
        json={"email": "New.Student@example.edu", "full_name": "  Новый   Студент "},
    )
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["email"] == "new.student@example.edu" and body["full_name"] == "Новый Студент"
    assert body["temporary_password"] and body["must_change_password"] is True
    login = post_login(client, "new.student@example.edu", body["temporary_password"])
    assert login.status_code == 200, login.text
    assert login.json()["setup_required"] == "PASSWORD_CHANGE_REQUIRED"
    duplicate = client.post(
        f"/api/v1/admin/groups/{group_id}/students",
        headers=bearer(teacher_tokens),
        json={"email": "student-a@example.edu", "full_name": "Кто-то"},
    )
    assert duplicate.status_code == 409 and duplicate.json()["detail"]["code"] == "USER_EXISTS"
    with_password = client.post(
        f"/api/v1/admin/groups/{group_id}/students",
        headers=bearer(teacher_tokens),
        json={"email": "p@example.edu", "full_name": "С паролем", "password": STRONG_PASSWORD},
    )
    assert with_password.status_code == 201
    assert with_password.json()["temporary_password"] is None

    members = client.get(
        f"/api/v1/admin/groups/{group_id}/members", headers=bearer(teacher_tokens)
    ).json()
    assert members["total"] == 4
    users = client.get("/api/v1/admin/users?q=new.student", headers=bearer(admin_tokens)).json()
    [new_user] = users["items"]
    assert [role["code"] for role in new_user["roles"]] == ["STUDENT"]
    assert new_user["groups"] == [{"id": group_id, "name": "ИС-22"}]

    # Другой преподаватель видит группу (назначение экзаменов), но не изменяет её.
    listed = client.get("/api/v1/admin/groups", headers=bearer(other_teacher_tokens)).json()
    assert [item["can_manage"] for item in listed["items"]] == [False]
    for method, url, payload in [
        ("PATCH", f"/api/v1/admin/groups/{group_id}", {"name": "Чужая"}),
        ("POST", f"/api/v1/admin/groups/{group_id}/members", {"user_ids": ["student-a"]}),
        (
            "POST",
            f"/api/v1/admin/groups/{group_id}/students",
            {"email": "x@example.edu", "full_name": "Икс"},
        ),
        ("DELETE", f"/api/v1/admin/groups/{group_id}/members/student-a", None),
        ("DELETE", f"/api/v1/admin/groups/{group_id}", None),
    ]:
        response = client.request(method, url, headers=bearer(other_teacher_tokens), json=payload)
        assert response.status_code == 403, (method, url, response.text)
        assert response.json()["detail"]["code"] == "GROUP_MANAGE_FORBIDDEN"
    foreign_import = client.post(
        f"/api/v1/admin/groups/{group_id}/import",
        headers={**bearer(other_teacher_tokens), **CSV_HEADERS},
        content="email,full_name\nz@example.edu,Зет Зетов\n".encode(),
    )
    assert foreign_import.status_code == 403

    mine = client.get("/api/v1/admin/groups?mine=true", headers=bearer(other_teacher_tokens))
    assert mine.json()["total"] == 0
    # Администратор управляет и группами преподавателей.
    admin_view = client.get("/api/v1/admin/groups", headers=bearer(admin_tokens)).json()
    assert admin_view["items"][0]["can_manage"] is True

    # Экзамен назначается группе целиком.
    exam = create_published_exam(client, teacher_tokens)
    assigned = client.post(
        f"/api/v1/exams/{exam['exam_id']}/assignments",
        headers=bearer(teacher_tokens),
        json={"group_ids": [group_id]},
    )
    assert assigned.status_code in (200, 201), assigned.text

    removed = client.delete(
        f"/api/v1/admin/groups/{group_id}/members/student-a2", headers=bearer(teacher_tokens)
    )
    assert removed.status_code == 204
    deleted = client.delete(f"/api/v1/admin/groups/{group_id}", headers=bearer(teacher_tokens))
    assert deleted.status_code == 204


def test_teacher_cannot_touch_admin_groups_or_accounts(
    client: TestClient, teacher_tokens: dict[str, str], admin_tokens: dict[str, str]
) -> None:
    admin_group = create_group(client, admin_tokens, "Администрация")
    assert admin_group["owner_id"] is None
    teacher_view = client.get("/api/v1/admin/groups", headers=bearer(teacher_tokens)).json()
    assert teacher_view["items"][0]["can_manage"] is False
    renamed = client.patch(
        f"/api/v1/admin/groups/{admin_group['id']}",
        headers=bearer(teacher_tokens),
        json={"name": "Моя"},
    )
    assert renamed.status_code == 403
    # Общий импорт (любые роли и группы), создание пользователей и роли — только администратор.
    assert (
        client.post(
            "/api/v1/admin/users/import",
            headers={**bearer(teacher_tokens), **CSV_HEADERS},
            content=b"email,full_name,role\nx@example.edu,X Y,ADMINISTRATOR\n",
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/v1/admin/users",
            headers=bearer(teacher_tokens),
            json={
                "email": "x@example.edu",
                "full_name": "X Y",
                "password": STRONG_PASSWORD,
                "role_codes": ["STUDENT"],
            },
        ).status_code
        == 403
    )
    assert (
        client.put(
            "/api/v1/admin/users/student-a/roles",
            headers=bearer(teacher_tokens),
            json={"role_codes": ["TEACHER"]},
        ).status_code
        == 403
    )
    assert (
        client.post(
            "/api/v1/admin/users/student-a/password-reset", headers=bearer(teacher_tokens)
        ).status_code
        == 403
    )


def test_teacher_imports_students_into_own_group(
    client: TestClient, teacher_tokens: dict[str, str], admin_tokens: dict[str, str]
) -> None:
    group = create_group(client, teacher_tokens, "ВТ-23")
    group_id = group["id"]
    csv_body = (
        "email;full_name;role;group\n"
        "anna@example.edu;Анна Иванова;;Чужая группа\n"
        "boris@example.edu;Борис Петров;student;\n"
        "student-a2@example.edu;Уже есть;;\n"
        "teacher-a2@example.edu;Коллега;;\n"
        "admin2@example.edu;Хитрый Админ;ADMINISTRATOR;\n"
    ).encode()
    url = f"/api/v1/admin/groups/{group_id}/import"
    preview = client.post(
        f"{url}?dry_run=true", headers={**bearer(teacher_tokens), **CSV_HEADERS}, content=csv_body
    )
    assert preview.status_code == 200, preview.text
    body = preview.json()
    assert (body["created"], body["skipped"], body["memberships_added"]) == (2, 1, 3)
    assert body["groups_created"] == 0 and body["credentials"] == []
    assert {(item["line"], item["code"]) for item in body["errors"]} == {
        (5, "USER_NOT_STUDENT"),
        (6, "ROLE_FORBIDDEN"),
    }

    imported = client.post(url, headers={**bearer(teacher_tokens), **CSV_HEADERS}, content=csv_body)
    assert imported.status_code == 200, imported.text
    result = imported.json()
    assert result["created"] == 2 and len(result["credentials"]) == 2
    # Сразу после импорта — список попавших в группу студентов, у новых — временный пароль.
    students = {item["email"]: item for item in result["students"]}
    assert {email: item["status"] for email, item in students.items()} == {
        "anna@example.edu": "CREATED",
        "boris@example.edu": "CREATED",
        "student-a2@example.edu": "ADDED",
    }
    assert students["anna@example.edu"]["temporary_password"]
    assert students["student-a2@example.edu"]["temporary_password"] is None
    assert [item["status"] for item in result["students"]] == ["CREATED", "CREATED", "ADDED"]
    # С временным паролем студент входит и обязан сменить его.
    login = post_login(
        client, "anna@example.edu", students["anna@example.edu"]["temporary_password"]
    )
    assert login.status_code == 200, login.text
    assert login.json()["setup_required"] == "PASSWORD_CHANGE_REQUIRED"
    members = client.get(
        f"/api/v1/admin/groups/{group_id}/members?limit=50", headers=bearer(teacher_tokens)
    ).json()
    assert {item["email"] for item in members["items"]} == {
        "anna@example.edu",
        "boris@example.edu",
        "student-a2@example.edu",
    }
    # Столбец group игнорируется: чужие группы не создаются.
    groups = client.get("/api/v1/admin/groups", headers=bearer(admin_tokens)).json()
    assert [item["name"] for item in groups["items"]] == ["ВТ-23"]
    admins = client.get("/api/v1/admin/users?q=admin2", headers=bearer(admin_tokens)).json()
    assert admins["total"] == 0

    repeated = client.post(url, headers={**bearer(teacher_tokens), **CSV_HEADERS}, content=csv_body)
    assert repeated.json()["created"] == 0 and repeated.json()["memberships_added"] == 0


def test_removing_student_from_last_group_frees_email(
    client: TestClient,
    teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    group_id = create_group(client, teacher_tokens, "ИС-23")["id"]
    other_id = create_group(client, teacher_tokens, "ИС-24")["id"]
    students_url = f"/api/v1/admin/groups/{group_id}/students"
    payload = {"email": "gone@example.edu", "full_name": "Ушедший Студент"}
    created = client.post(students_url, headers=bearer(teacher_tokens), json=payload)
    assert created.status_code == 201, created.text
    user_id = created.json()["user_id"]
    client.post(
        f"/api/v1/admin/groups/{other_id}/members",
        headers=bearer(teacher_tokens),
        json={"user_ids": [user_id]},
    )

    # Из одной из двух групп — учётная запись остаётся.
    first = client.delete(
        f"/api/v1/admin/groups/{other_id}/members/{user_id}", headers=bearer(teacher_tokens)
    )
    assert first.status_code == 204
    found = client.get("/api/v1/admin/users?q=gone@", headers=bearer(admin_tokens)).json()
    assert found["total"] == 1

    # Из последней группы: студент без следов в системе удаляется, e-mail свободен.
    last = client.delete(
        f"/api/v1/admin/groups/{group_id}/members/{user_id}", headers=bearer(teacher_tokens)
    )
    assert last.status_code == 204
    found = client.get("/api/v1/admin/users?q=gone@", headers=bearer(admin_tokens)).json()
    assert found["total"] == 0
    again = client.post(students_url, headers=bearer(teacher_tokens), json=payload)
    assert again.status_code == 201, again.text
    assert again.json()["user_id"] != user_id

    # Студент, который уже входил, архивируется: история сохраняется, адрес освобождается.
    login = post_login(client, "gone@example.edu", again.json()["temporary_password"])
    assert login.status_code == 200, login.text
    archived_id = again.json()["user_id"]
    removed = client.delete(
        f"/api/v1/admin/groups/{group_id}/members/{archived_id}", headers=bearer(teacher_tokens)
    )
    assert removed.status_code == 204
    users = client.get("/api/v1/admin/users?q=deleted-", headers=bearer(admin_tokens)).json()
    [archived] = [user for user in users["items"] if user["id"] == archived_id]
    assert archived["status"] == "DISABLED" and archived["email"].startswith("deleted-")
    blocked = post_login(client, "gone@example.edu", again.json()["temporary_password"])
    assert blocked.status_code == 401
    third = client.post(students_url, headers=bearer(teacher_tokens), json=payload)
    assert third.status_code == 201, third.text

    # Студент другой группы и сотрудник адрес не освобождают.
    for email in ["gone@example.edu", "teacher-a2@example.edu"]:
        busy = client.post(
            students_url,
            headers=bearer(teacher_tokens),
            json={"email": email, "full_name": "Кто-то"},
        )
        assert busy.status_code == 409 and busy.json()["detail"]["code"] == "USER_EXISTS"
