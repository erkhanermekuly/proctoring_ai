from datetime import timedelta

from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, start_session


def test_student_cannot_see_questions_before_exam_starts(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    exam = create_published_exam(
        client, teacher_tokens, starts_in=timedelta(days=30), ends_in=timedelta(days=31)
    )
    assign(client, teacher_tokens, exam["exam_id"], "student-a")

    view = client.get(f"/api/v1/exams/{exam['exam_id']}", headers=bearer(student_tokens))
    assert view.status_code == 200
    assert view.json()["questions"] == []
    assert "2 + 2" not in view.text

    assignments = client.get("/api/v1/me/assignments", headers=bearer(student_tokens))
    assert assignments.json()[0]["can_start"] is False

    session = client.post(
        "/api/v1/sessions",
        headers=bearer(student_tokens),
        json={"assignment_id": assignments.json()[0]["id"]},
    )
    assert session.status_code == 409
    assert session.json()["detail"]["code"] == "EXAM_NOT_STARTED"


def test_questions_are_only_served_inside_running_session(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    exam = create_published_exam(client, teacher_tokens)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    created = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    )
    assert created.status_code == 201
    session_id = created.json()["id"]

    before_start = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens))
    assert before_start.json()["status"] == "CREATED"
    assert before_start.json()["exam"]["questions"] == []

    duplicate = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["detail"] == {"code": "SESSION_ALREADY_OPEN", "session_id": session_id}


def test_unassigned_student_and_other_tenant_get_404(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    exam = create_published_exam(client, teacher_tokens)
    other_student = login(client, "student-a2@example.edu")
    assert (
        client.get(f"/api/v1/exams/{exam['exam_id']}", headers=bearer(other_student)).status_code
        == 404
    )
    other_tenant = login(client, "student@example.edu", organization="university-b")
    assert (
        client.get(f"/api/v1/exams/{exam['exam_id']}", headers=bearer(other_tenant)).status_code
        == 404
    )


def test_second_attempt_is_allowed_only_after_first_is_closed(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    exam = create_published_exam(client, teacher_tokens, max_attempts=2, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    first = start_session(client, student_tokens, assignment_id)
    blocked = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    )
    assert blocked.status_code == 409
    submitted = client.post(
        f"/api/v1/sessions/{first['session_id']}/submit", headers=bearer(student_tokens)
    )
    assert submitted.status_code == 200
    second = start_session(client, student_tokens, assignment_id)
    assert second["status"] == "IN_PROGRESS"
    third = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    )
    assert third.status_code == 409
