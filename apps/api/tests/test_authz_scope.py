"""Область доступа внутри организации: владелец, сотрудники экзамена, надзорные роли."""

from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, event, start_session
from tests.helpers_exams import make_exam


def test_proctor_oversees_every_exam_but_cannot_manage(
    client: TestClient,
    teacher_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    """Проктор = экзаменационная комиссия: видит все экзамены организации без назначения в
    сотрудники (exams.oversee), читает отчёты, но управлять экзаменом не может."""
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    exam_id = exam["exam_id"]
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    proctor = bearer(proctor_tokens)
    listed = client.get("/api/v1/exams", headers=proctor).json()
    assert [item["id"] for item in listed] == [exam_id]
    assert listed[0]["can_manage"] is False
    assert client.get(f"/api/v1/exams/{exam_id}/sessions", headers=proctor).status_code == 200
    assert (
        client.get(f"/api/v1/sessions/{session_id}/incidents", headers=proctor).status_code == 200
    )
    assert (
        client.get(f"/api/v1/reports/exams/{exam_id}/sessions", headers=proctor).status_code == 200
    )
    assert client.post(f"/api/v1/exams/{exam_id}/publish", headers=proctor).status_code == 403
    assert (
        client.post(
            f"/api/v1/exams/{exam_id}/staff",
            headers=proctor,
            json={"user_ids": ["teacher-a2"], "role": "PROCTOR"},
        ).status_code
        == 403
    )
    draft = make_exam(
        client, teacher_tokens, [exam["question_id"]], publish=False, title="Черновик"
    )
    assert draft["id"] in {
        item["id"] for item in client.get("/api/v1/exams", headers=proctor).json()
    }


def test_other_teacher_cannot_touch_foreign_exam(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    exam = create_published_exam(client, teacher_tokens)
    exam_id = exam["exam_id"]
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1)]},
    )
    incident_id = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()[0]["id"]
    client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))

    foreign = bearer(other_teacher_tokens)
    assert client.get("/api/v1/exams", headers=foreign).json() == []
    assert client.get(f"/api/v1/exams/{exam_id}", headers=foreign).status_code == 404
    assert client.post(f"/api/v1/exams/{exam_id}/publish", headers=foreign).status_code == 404
    assert (
        client.post(
            f"/api/v1/exams/{exam_id}/assignments",
            headers=foreign,
            json={"student_ids": ["student-a2"]},
        ).status_code
        == 404
    )
    assert client.get(f"/api/v1/exams/{exam_id}/sessions", headers=foreign).status_code == 404
    assert client.get(f"/api/v1/sessions/{session_id}/risk", headers=foreign).status_code == 404
    assert (
        client.get(f"/api/v1/sessions/{session_id}/incidents", headers=foreign).status_code == 404
    )
    assert client.get(f"/api/v1/sessions/{session_id}/evidence", headers=foreign).status_code == 404
    assert client.get("/api/v1/incidents", headers=foreign).json() == []
    assert (
        client.post(
            f"/api/v1/incidents/{incident_id}/review",
            headers=foreign,
            json={
                "decision": "CONFIRMED",
                "rationale": "Попытка чужого преподавателя.",
                "idempotency_key": "foreign-review-0001",
            },
        ).status_code
        == 404
    )
    assert (
        client.patch(
            f"/api/v1/sessions/{session_id}/answers/{exam['essay_id']}/grade",
            headers=foreign,
            json={"awarded_points": 2},
        ).status_code
        == 404
    )
    assert client.get(f"/api/v1/reports/sessions/{session_id}", headers=foreign).status_code == 404
    assert (
        client.get(f"/api/v1/reports/exams/{exam_id}/export.csv", headers=foreign).status_code
        == 404
    )


def test_staff_assignment_grants_scoped_access(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    exam = create_published_exam(client, teacher_tokens)
    exam_id = exam["exam_id"]
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]

    # Проктор (= комиссия) видит все экзамены организации и без назначения в сотрудники…
    assert (
        client.get(f"/api/v1/exams/{exam_id}/sessions", headers=bearer(proctor_tokens)).status_code
        == 200
    )
    # …а преподаватель-коллега — только после добавления в сотрудники экзамена.
    assert (
        client.get(
            f"/api/v1/exams/{exam_id}/sessions", headers=bearer(other_teacher_tokens)
        ).status_code
        == 404
    )

    rejected_student = client.post(
        f"/api/v1/exams/{exam_id}/staff",
        headers=bearer(teacher_tokens),
        json={"user_ids": ["student-a2"], "role": "PROCTOR"},
    )
    assert rejected_student.status_code == 422

    added = client.post(
        f"/api/v1/exams/{exam_id}/staff",
        headers=bearer(teacher_tokens),
        json={"user_ids": ["proctor-a", "teacher-a2"], "role": "PROCTOR"},
    )
    assert added.status_code == 201, added.text
    assert {item["user_id"] for item in added.json()} == {"proctor-a", "teacher-a2"}

    monitor = client.get(f"/api/v1/exams/{exam_id}/sessions", headers=bearer(proctor_tokens))
    assert monitor.status_code == 200
    assert monitor.json()[0]["id"] == session_id
    assert (
        client.get("/api/v1/exams", headers=bearer(other_teacher_tokens)).json()[0]["id"] == exam_id
    )
    # Проктор без exams.grade всё равно не может оценивать.
    assert (
        client.patch(
            f"/api/v1/sessions/{session_id}/answers/{exam['essay_id']}/grade",
            headers=bearer(proctor_tokens),
            json={"awarded_points": 1},
        ).status_code
        == 403
    )


def test_oversight_roles_see_every_exam(
    client: TestClient, teacher_tokens: dict[str, str], admin_tokens: dict[str, str]
) -> None:
    exam = create_published_exam(client, teacher_tokens)
    committee = login(client, "committee-a@example.edu")
    assert (
        client.get(f"/api/v1/exams/{exam['exam_id']}", headers=bearer(admin_tokens)).status_code
        == 200
    )
    assert (
        client.get(f"/api/v1/exams/{exam['exam_id']}", headers=bearer(committee)).status_code == 200
    )
    assert client.get("/api/v1/exams", headers=bearer(committee)).json()[0]["id"] == exam["exam_id"]


def test_assignments_require_student_role(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    exam = create_published_exam(client, teacher_tokens)
    response = client.post(
        f"/api/v1/exams/{exam['exam_id']}/assignments",
        headers=bearer(teacher_tokens),
        json={"student_ids": ["proctor-a"]},
    )
    assert response.status_code == 422


async def test_management_helpers_filter_mixed_organizations() -> None:
    from unittest.mock import AsyncMock

    from app.authz import OVERSEE_PERMISSION, can_manage_exam, managed_exam_ids
    from app.dependencies import Principal
    from app.models import Exam, User

    db = AsyncMock()
    local = Exam(id="local", organization_id="a", created_by="owner")
    foreign = Exam(id="foreign", organization_id="b", created_by="other")
    for permissions in (frozenset(), frozenset({OVERSEE_PERMISSION})):
        principal = Principal(User(id="owner"), "a", permissions)
        assert await can_manage_exam(db, principal, local)
        assert not await can_manage_exam(db, principal, foreign)
        assert await managed_exam_ids(db, principal, [local, foreign]) == {"local"}
    db.scalar.assert_not_called()
    db.scalars.assert_not_called()
