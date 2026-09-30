"""Область доступа внутри организации: владелец, сотрудники экзамена, надзорные роли."""

from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, event, start_session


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

    assert (
        client.get(f"/api/v1/exams/{exam_id}/sessions", headers=bearer(proctor_tokens)).status_code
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
