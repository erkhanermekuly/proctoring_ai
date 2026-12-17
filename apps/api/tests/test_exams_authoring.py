"""Экзамены: черновик, изменение, проверки публикации, архив, сотрудники и их роли."""

from datetime import timedelta

from fastapi.testclient import TestClient

from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import iso, start_session
from tests.helpers_exams import make_bank, make_exam, make_question


def problem_codes(response) -> set[str]:  # noqa: ANN001
    return {item["code"] for item in response.json()["detail"]["errors"]}


def test_draft_lifecycle_with_publish_checks(
    client: TestClient, teacher_tokens: dict[str, str], admin_tokens: dict[str, str]
) -> None:
    headers = bearer(teacher_tokens)
    bank_id = make_bank(client, teacher_tokens)
    first = make_question(client, teacher_tokens, bank_id, "SINGLE_CHOICE")
    second = make_question(client, teacher_tokens, bank_id, "ESSAY")
    exam = make_exam(
        client,
        teacher_tokens,
        [],
        publish=False,
        allowed_materials="Калькулятор",
        results_visibility="IMMEDIATE",
        questions_per_attempt=3,
    )
    assert exam["status"] == "DRAFT"
    assert exam["can_manage"] is True and exam["question_count"] == 0
    assert exam["allowed_materials"] == "Калькулятор"
    exam_id = exam["id"]

    not_ready = client.post(f"/api/v1/exams/{exam_id}/publish", headers=headers)
    assert not_ready.status_code == 409
    assert not_ready.json()["detail"]["code"] == "EXAM_NOT_READY"
    assert {"EXAM_NO_QUESTIONS", "QUESTIONS_PER_ATTEMPT_TOO_LARGE"} <= problem_codes(not_ready)

    now = utc_now()
    patched = client.patch(
        f"/api/v1/exams/{exam_id}",
        headers=headers,
        json={
            "question_ids": [second["id"], first["id"]],
            "questions_per_attempt": 1,
            "duration_minutes": 600,
            "starts_at": iso(now - timedelta(minutes=10)),
            "ends_at": iso(now + timedelta(hours=1)),
            "title": "  Final exam  ",
            "randomize_questions": True,
        },
    )
    assert patched.status_code == 200, patched.text
    body = patched.json()
    assert [item["id"] for item in body["questions"]] == [second["id"], first["id"]]
    assert body["title"] == "Final exam" and body["questions_per_attempt"] == 1
    assert body["randomize_questions"] is True
    too_long = client.post(f"/api/v1/exams/{exam_id}/publish", headers=headers)
    assert problem_codes(too_long) == {"EXAM_DURATION_EXCEEDS_WINDOW"}
    null_title = client.patch(f"/api/v1/exams/{exam_id}", headers=headers, json={"title": None})
    assert null_title.status_code == 422
    bad_window = client.patch(
        f"/api/v1/exams/{exam_id}",
        headers=headers,
        json={"ends_at": iso(now - timedelta(hours=1))},
    )
    assert bad_window.status_code == 422
    assert bad_window.json()["detail"]["code"] == "EXAM_INVALID"
    client.patch(f"/api/v1/exams/{exam_id}", headers=headers, json={"duration_minutes": 45})

    published = client.post(f"/api/v1/exams/{exam_id}/publish", headers=headers)
    assert published.status_code == 200, published.text
    assert published.json()["status"] == "PUBLISHED"
    assert client.post(f"/api/v1/exams/{exam_id}/publish", headers=headers).status_code == 200
    frozen = client.patch(f"/api/v1/exams/{exam_id}", headers=headers, json={"title": "Later"})
    assert frozen.status_code == 409
    assert frozen.json()["detail"]["code"] == "EXAM_NOT_EDITABLE"

    audit = client.get("/api/v1/admin/audit-logs?limit=100", headers=bearer(admin_tokens))
    actions = [entry["action"] for entry in audit.json()]
    assert {"exam.created", "exam.updated", "exam.published"} <= set(actions)


def test_archive_waits_for_running_attempts(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    headers = bearer(teacher_tokens)
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "TRUE_FALSE")
    exam = make_exam(client, teacher_tokens, [question["id"]])
    assigned = client.post(
        f"/api/v1/exams/{exam['id']}/assignments",
        headers=headers,
        json={"student_ids": ["student-a"]},
    )
    session_id = start_session(client, student_tokens, assigned.json()[0]["id"])["session_id"]
    blocked = client.post(f"/api/v1/exams/{exam['id']}/archive", headers=headers)
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "EXAM_HAS_ACTIVE_SESSIONS"
    client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    archived = client.post(f"/api/v1/exams/{exam['id']}/archive", headers=headers)
    assert archived.status_code == 200 and archived.json()["status"] == "ARCHIVED"
    listed = client.get("/api/v1/me/assignments", headers=bearer(student_tokens)).json()
    assert listed == []


def test_policy_must_belong_to_the_organization(
    client: TestClient, teacher_tokens: dict[str, str], admin_tokens: dict[str, str]
) -> None:
    unknown = make_exam_response(client, teacher_tokens, policy_id="no-such-policy")
    assert unknown.status_code == 422
    assert unknown.json()["detail"]["code"] == "POLICY_NOT_FOUND"
    policy = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": "Exam policy", "mode": "HYBRID", "risk_profile": "BALANCED"},
    )
    assert policy.status_code == 201, policy.text
    created = make_exam_response(client, teacher_tokens, policy_id=policy.json()["id"])
    assert created.status_code == 201, created.text
    assert created.json()["policy_id"] == policy.json()["id"]


def make_exam_response(client: TestClient, tokens: dict[str, str], **fields):  # noqa: ANN003, ANN201
    now = utc_now()
    return client.post(
        "/api/v1/exams",
        headers=bearer(tokens),
        json={
            "title": "Policy exam",
            "starts_at": iso(now),
            "ends_at": iso(now + timedelta(hours=2)),
            "duration_minutes": 30,
            **fields,
        },
    )


def test_proctor_staff_is_read_only_and_staff_can_be_revoked(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    owner, colleague = bearer(teacher_tokens), bearer(other_teacher_tokens)
    bank_id = make_bank(client, teacher_tokens)
    question = make_question(client, teacher_tokens, bank_id, "ESSAY")
    exam = make_exam(client, teacher_tokens, [question["id"]], publish=False)
    exam_id = exam["id"]
    added = client.post(
        f"/api/v1/exams/{exam_id}/staff",
        headers=owner,
        json={"user_ids": ["teacher-a2", "proctor-a"], "role": "PROCTOR"},
    )
    assert added.status_code == 201, added.text
    assert {(item["user_id"], item["full_name"]) for item in added.json()} == {
        ("teacher-a2", "Teacher A2"),
        ("proctor-a", "Proctor A"),
    }
    view = client.get(f"/api/v1/exams/{exam_id}", headers=colleague)
    assert view.status_code == 200 and view.json()["can_manage"] is False
    assert client.get("/api/v1/exams", headers=colleague).json()[0]["can_manage"] is False
    for method, path, body in [
        ("PATCH", f"/api/v1/exams/{exam_id}", {"title": "Hijacked"}),
        ("POST", f"/api/v1/exams/{exam_id}/publish", None),
        ("POST", f"/api/v1/exams/{exam_id}/archive", None),
        ("POST", f"/api/v1/exams/{exam_id}/assignments", {"student_ids": ["student-a"]}),
        ("GET", f"/api/v1/exams/{exam_id}/assignments", None),
        ("POST", f"/api/v1/exams/{exam_id}/staff", {"user_ids": ["teacher-a2"], "role": "TEACHER"}),
        ("DELETE", f"/api/v1/exams/{exam_id}/staff/proctor-a", None),
    ]:
        response = client.request(method, path, headers=colleague, json=body)
        assert response.status_code == 403, (method, path, response.text)
        assert response.json()["detail"]["code"] == "EXAM_MANAGE_FORBIDDEN"

    mismatch = client.post(
        f"/api/v1/exams/{exam_id}/staff",
        headers=owner,
        json={"user_ids": ["proctor-a"], "role": "TEACHER"},
    )
    assert mismatch.status_code == 422
    assert mismatch.json()["detail"]["code"] == "STAFF_ROLE_MISMATCH"
    promoted = client.post(
        f"/api/v1/exams/{exam_id}/staff",
        headers=owner,
        json={"user_ids": ["teacher-a2"], "role": "TEACHER"},
    )
    assert promoted.status_code == 201
    roles = {item["user_id"]: item["role"] for item in promoted.json()}
    assert roles == {"teacher-a2": "TEACHER", "proctor-a": "PROCTOR"}
    edited = client.patch(f"/api/v1/exams/{exam_id}", headers=colleague, json={"title": "Shared"})
    assert edited.status_code == 200, edited.text

    removed = client.delete(f"/api/v1/exams/{exam_id}/staff/teacher-a2", headers=owner)
    assert removed.status_code == 204
    assert client.get(f"/api/v1/exams/{exam_id}", headers=colleague).status_code == 404
    missing = client.delete(f"/api/v1/exams/{exam_id}/staff/teacher-a2", headers=owner)
    assert missing.status_code == 404
    audit = client.get("/api/v1/admin/audit-logs?limit=100", headers=bearer(admin_tokens))
    removal = [entry for entry in audit.json() if entry["action"] == "exam.staff_removed"]
    assert removal and removal[0]["old_values"] == {"user_id": "teacher-a2", "role": "TEACHER"}


def test_server_time_is_typed_utc(client: TestClient, teacher_tokens: dict[str, str]) -> None:
    exam = make_exam_response(client, teacher_tokens)
    response = client.get(
        f"/api/v1/exams/{exam.json()['id']}/server-time", headers=bearer(teacher_tokens)
    )
    assert response.status_code == 200
    assert response.json()["server_time"].endswith("Z")
