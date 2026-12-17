"""Монитор экзамена: риск null без данных, сортировка по риску, счётчики по экзамену,
лента событий сессии."""

from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, event, start_session
from tests.helpers_proctoring import ai_event, post_events


def test_monitor_rows_sort_and_timeline(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    other_tokens = login(client, "student-a2@example.edu")
    quiet = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    risky = start_session(
        client, other_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a2")
    )["session_id"]
    post_events(
        client,
        other_tokens,
        risky,
        ai_event(1, "PHONE_DETECTED"),
        event(2, "NETWORK_LOST", source="sensor"),
    )
    # Инциденты другого экзамена не влияют на счётчики этого.
    other_exam = create_published_exam(client, teacher_tokens, with_essay=False)
    foreign = start_session(
        client,
        student_tokens,
        assign(client, teacher_tokens, other_exam["exam_id"], "student-a"),
    )["session_id"]
    post_events(client, student_tokens, foreign, ai_event(1, "MULTIPLE_FACES"))

    response = client.get(
        f"/api/v1/exams/{exam['exam_id']}/sessions?sort=risk", headers=bearer(teacher_tokens)
    )
    assert response.status_code == 200, response.text
    assert response.headers["X-Total-Count"] == "2"
    rows = response.json()
    assert [row["id"] for row in rows] == [risky, quiet]
    assert rows[0]["risk_score"] > 0 and rows[1]["risk_score"] is None
    assert rows[0]["open_incidents"] == 1 and rows[0]["technical_incidents"] == 1
    assert rows[1]["open_incidents"] == 0
    by_name = client.get(
        f"/api/v1/exams/{exam['exam_id']}/sessions?sort=name", headers=bearer(teacher_tokens)
    ).json()
    assert [row["student_name"] for row in by_name] == sorted(row["student_name"] for row in rows)

    timeline = client.get(f"/api/v1/sessions/{risky}/events", headers=bearer(teacher_tokens)).json()
    assert [item["event_type"] for item in timeline] == ["PHONE_DETECTED", "NETWORK_LOST"]
    assert all(item["incident_id"] for item in timeline)
    filtered = client.get(
        f"/api/v1/sessions/{risky}/events?after_sequence=1", headers=bearer(teacher_tokens)
    ).json()
    assert [item["sequence_number"] for item in filtered] == [2]
    unknown = client.get(
        f"/api/v1/sessions/{risky}/events?types=NOPE", headers=bearer(teacher_tokens)
    )
    assert unknown.status_code == 422
    assert (
        client.get(f"/api/v1/sessions/{risky}/events", headers=bearer(other_tokens)).status_code
        == 403
    )


def test_monitor_rows_carry_groups_progress_and_last_event(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    group = client.post(
        "/api/v1/admin/groups", headers=bearer(admin_tokens), json={"name": "ИС-21"}
    ).json()
    client.post(
        f"/api/v1/admin/groups/{group['id']}/members",
        headers=bearer(admin_tokens),
        json={"user_ids": ["student-a"]},
    )
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    session_id = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    [row] = client.get(
        f"/api/v1/exams/{exam['exam_id']}/sessions", headers=bearer(teacher_tokens)
    ).json()
    assert row["groups"] == [{"id": group["id"], "name": "ИС-21"}]
    assert (row["answered_count"], row["question_count"]) == (0, 1)
    assert row["last_event_type"] is None

    saved = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(student_tokens),
        json={
            "question_id": exam["question_id"],
            "value": exam["correct_option_id"],
            "expected_version": 0,
            "idempotency_key": "monitor-progress-1",
        },
    )
    assert saved.status_code == 200, saved.text
    post_events(client, student_tokens, session_id, event(1, "TAB_HIDDEN"))
    [row] = client.get(
        f"/api/v1/exams/{exam['exam_id']}/sessions", headers=bearer(teacher_tokens)
    ).json()
    assert row["answered_count"] == 1
    assert row["last_event_type"] == "TAB_HIDDEN" and row["last_event_at"]
