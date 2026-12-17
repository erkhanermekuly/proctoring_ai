"""Назначения: студенты и группы, черновик и опубликованный экзамен, приспособления."""

from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import Group, UserGroup
from tests.conftest import bearer, login
from tests.helpers import start_session
from tests.helpers_exams import make_bank, make_exam, make_question, run_db


def draft_exam(client: TestClient, tokens: dict[str, str]) -> str:
    bank_id = make_bank(client, tokens)
    question = make_question(client, tokens, bank_id, "TRUE_FALSE")
    return make_exam(client, tokens, [question["id"]], publish=False)["id"]


def test_groups_accommodations_and_listing(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    headers = bearer(teacher_tokens)
    exam_id = draft_exam(client, teacher_tokens)
    run_db(
        session_factory,
        Group(id="group-1", organization_id="org-a", name="ИС-21"),
        Group(id="group-b", organization_id="org-b", name="Foreign"),
        UserGroup(user_id="student-a", group_id="group-1"),
        UserGroup(user_id="student-a2", group_id="group-1"),
        UserGroup(user_id="teacher-a2", group_id="group-1"),
    )
    unknown = client.post(
        f"/api/v1/exams/{exam_id}/assignments", headers=headers, json={"group_ids": ["group-b"]}
    )
    assert unknown.status_code == 422
    assert unknown.json()["detail"]["code"] == "UNKNOWN_GROUPS"
    invalid = client.post(
        f"/api/v1/exams/{exam_id}/assignments",
        headers=headers,
        json={"group_ids": ["group-1"], "accommodations": {"disabled_detectors": ["browser"]}},
    )
    assert invalid.status_code == 422
    assert invalid.json()["detail"]["code"] == "ACCOMMODATIONS_INVALID"

    created = client.post(
        f"/api/v1/exams/{exam_id}/assignments",
        headers=headers,
        json={
            "group_ids": ["group-1"],
            "extra_time_minutes": 15,
            "accommodations": {"disabled_detectors": ["head_pose", "head_pose"], "note": " ok "},
        },
    )
    assert created.status_code == 201, created.text
    assert {item["student_id"] for item in created.json()} == {"student-a", "student-a2"}
    assert created.json()[0]["accommodations"] == {
        "disabled_detectors": ["head_pose"],
        "note": "ok",
    }
    assert created.headers["x-skipped-count"] == "0"
    again = client.post(
        f"/api/v1/exams/{exam_id}/assignments",
        headers=headers,
        json={"student_ids": ["student-a"], "group_ids": ["group-1"]},
    )
    assert again.status_code == 201 and again.json() == []
    assert again.headers["x-skipped-count"] == "2"

    listing = client.get(f"/api/v1/exams/{exam_id}/assignments", headers=headers)
    assert listing.status_code == 200, listing.text
    page = listing.json()
    assert page["total"] == 2
    row = next(item for item in page["items"] if item["student_id"] == "student-a")
    assert row["student_name"] == "Student A" and row["student_email"] == "student-a@example.edu"
    assert row["groups"] == [{"id": "group-1", "name": "ИС-21"}]
    assert row["extra_time_minutes"] == 15 and row["attempts_used"] == 0
    searched = client.get(f"/api/v1/exams/{exam_id}/assignments?q=A2@EXAMPLE", headers=headers)
    assert [item["student_id"] for item in searched.json()["items"]] == ["student-a2"]

    updated = client.patch(
        f"/api/v1/exams/{exam_id}/assignments/{row['id']}",
        headers=headers,
        json={"extra_time_minutes": 30, "accommodations": None},
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["extra_time_minutes"] == 30 and updated.json()["accommodations"] is None

    client.post(f"/api/v1/exams/{exam_id}/publish", headers=headers)
    session = start_session(client, student_tokens, row["id"])
    listed = client.get(f"/api/v1/exams/{exam_id}/assignments", headers=headers).json()
    with_session = next(item for item in listed["items"] if item["id"] == row["id"])
    assert with_session["attempts_used"] == 1
    assert with_session["last_session"]["id"] == session["session_id"]
    locked = client.patch(
        f"/api/v1/exams/{exam_id}/assignments/{row['id']}",
        headers=headers,
        json={"extra_time_minutes": 60},
    )
    assert locked.status_code == 409
    assert locked.json()["detail"]["code"] == "ASSIGNMENT_HAS_SESSIONS"
    assert (
        client.delete(
            f"/api/v1/exams/{exam_id}/assignments/{row['id']}", headers=headers
        ).status_code
        == 409
    )
    other = next(item for item in listed["items"] if item["student_id"] == "student-a2")
    deleted = client.delete(f"/api/v1/exams/{exam_id}/assignments/{other['id']}", headers=headers)
    assert deleted.status_code == 204
    other_student = login(client, "student-a2@example.edu")
    assert client.get("/api/v1/me/assignments", headers=bearer(other_student)).json() == []


def test_assignment_rules(client: TestClient, teacher_tokens: dict[str, str]) -> None:
    headers = bearer(teacher_tokens)
    exam_id = draft_exam(client, teacher_tokens)
    empty = client.post(f"/api/v1/exams/{exam_id}/assignments", headers=headers, json={})
    assert empty.status_code == 422
    not_student = client.post(
        f"/api/v1/exams/{exam_id}/assignments", headers=headers, json={"student_ids": ["student-b"]}
    )
    assert not_student.status_code == 422
    assert not_student.json()["detail"]["code"] == "UNKNOWN_STUDENTS"
    too_long = client.post(
        f"/api/v1/exams/{exam_id}/assignments",
        headers=headers,
        json={"student_ids": ["student-a"], "extra_time_minutes": 601},
    )
    assert too_long.status_code == 422
    client.post(f"/api/v1/exams/{exam_id}/publish", headers=headers)
    client.post(f"/api/v1/exams/{exam_id}/archive", headers=headers)
    archived = client.post(
        f"/api/v1/exams/{exam_id}/assignments", headers=headers, json={"student_ids": ["student-a"]}
    )
    assert archived.status_code == 409
    assert archived.json()["detail"]["code"] == "EXAM_ARCHIVED"


def test_group_assignment_follows_new_members(
    client: TestClient,
    teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """Назначение группе — постоянное: студент, добавленный в группу позже, получает экзамен
    с теми же условиями; сотрудники и уже назначенные пропускаются."""
    headers = bearer(teacher_tokens)
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    exam_id = make_exam(client, teacher_tokens, [question["id"]], publish=True)["id"]
    run_db(
        session_factory,
        Group(id="group-f", organization_id="org-a", name="ИС-23", owner_id="teacher-a"),
        UserGroup(user_id="student-a", group_id="group-f"),
    )
    created = client.post(
        f"/api/v1/exams/{exam_id}/assignments",
        headers=headers,
        json={"group_ids": ["group-f"], "extra_time_minutes": 10},
    )
    assert created.status_code == 201, created.text
    assert [item["student_id"] for item in created.json()] == ["student-a"]

    # Преподаватель добавляет в группу ещё одного студента — назначение появляется само.
    added = client.post(
        "/api/v1/admin/groups/group-f/members",
        headers=headers,
        json={"user_ids": ["student-a2"]},
    )
    assert added.status_code == 200, added.text
    rows = client.get(f"/api/v1/exams/{exam_id}/assignments", headers=headers).json()
    by_student = {row["student_id"]: row for row in rows["items"]}
    assert set(by_student) == {"student-a", "student-a2"}
    assert by_student["student-a2"]["extra_time_minutes"] == 10
    second = login(client, "student-a2@example.edu")
    mine = client.get("/api/v1/me/assignments", headers=bearer(second))
    assert mine.status_code == 200
    assert [item["exam"]["id"] for item in mine.json()] == [exam_id]

    # Сотрудник, добавленный администратором в группу, назначения не получает.
    staff = client.post(
        "/api/v1/admin/groups/group-f/members",
        headers=bearer(admin_tokens),
        json={"user_ids": ["teacher-a2"]},
    )
    assert staff.status_code == 200, staff.text
    rows = client.get(f"/api/v1/exams/{exam_id}/assignments", headers=headers).json()
    assert {row["student_id"] for row in rows["items"]} == {"student-a", "student-a2"}

    # Карточка групп: связь видна со счётчиками (из 2 активных студентов назначены 2).
    groups = client.get(f"/api/v1/exams/{exam_id}/assignments/groups", headers=headers)
    assert groups.status_code == 200, groups.text
    summary = [
        (g["name"], g["member_count"], g["assigned_count"], g["extra_time_minutes"])
        for g in groups.json()
    ]
    assert summary == [("ИС-23", 2, 2, 10)]

    # Новый студент, созданный сразу в группе, тоже получает экзамен.
    new_student = client.post(
        "/api/v1/admin/groups/group-f/students",
        headers=headers,
        json={"email": "fresh@example.edu", "full_name": "Fresh Student"},
    )
    assert new_student.status_code == 201, new_student.text
    rows = client.get(f"/api/v1/exams/{exam_id}/assignments", headers=headers).json()
    assert "fresh@example.edu" in {row["student_email"] for row in rows["items"]}


def test_unassigning_a_group_stops_auto_assignment(
    client: TestClient,
    teacher_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    headers = bearer(teacher_tokens)
    exam_id = draft_exam(client, teacher_tokens)
    run_db(
        session_factory,
        Group(id="group-u", organization_id="org-a", name="ИС-24", owner_id="teacher-a"),
        UserGroup(user_id="student-a", group_id="group-u"),
    )
    created = client.post(
        f"/api/v1/exams/{exam_id}/assignments", headers=headers, json={"group_ids": ["group-u"]}
    )
    assert created.status_code == 201, created.text
    gone = client.delete(f"/api/v1/exams/{exam_id}/assignments/groups/group-u", headers=headers)
    assert gone.status_code == 204, gone.text
    again = client.delete(f"/api/v1/exams/{exam_id}/assignments/groups/group-u", headers=headers)
    assert again.status_code == 404
    assert again.json()["detail"]["code"] == "GROUP_ASSIGNMENT_NOT_FOUND"
    assert client.get(f"/api/v1/exams/{exam_id}/assignments/groups", headers=headers).json() == []
    # Уже назначенный студент доступ сохраняет, новый участник группы экзамен не получает.
    added = client.post(
        "/api/v1/admin/groups/group-u/members", headers=headers, json={"user_ids": ["student-a2"]}
    )
    assert added.status_code == 200, added.text
    rows = client.get(f"/api/v1/exams/{exam_id}/assignments", headers=headers).json()
    assert {row["student_id"] for row in rows["items"]} == {"student-a"}
