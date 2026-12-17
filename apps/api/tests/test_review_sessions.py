"""Разбор сессий: очередь по попыткам, сводка попытки и протокол CSV (только чтение)."""

from datetime import timedelta

from fastapi.testclient import TestClient

from app.timeutils import utc_now
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, event, iso, start_session
from tests.helpers_proctoring import add_staff, ai_event, post_events, review


def at(seconds_ago: int) -> str:
    return iso(utc_now() - timedelta(seconds=seconds_ago))


def incidents_of(client: TestClient, tokens: dict[str, str], session_id: str) -> list[dict]:
    response = client.get(f"/api/v1/sessions/{session_id}/incidents", headers=bearer(tokens))
    assert response.status_code == 200, response.text
    return response.json()


def queue(client: TestClient, tokens: dict[str, str], query: str = "") -> tuple[list[dict], int]:
    response = client.get(f"/api/v1/review/sessions{query}", headers=bearer(tokens))
    assert response.status_code == 200, response.text
    return response.json(), int(response.headers["X-Total-Count"])


def test_queue_groups_incidents_by_session_and_filters_buckets(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    add_staff(client, teacher_tokens, exam["exam_id"], "proctor-a", "PROCTOR")
    other_tokens = login(client, "student-a2@example.edu")
    busy = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    calm = start_session(
        client, other_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a2")
    )["session_id"]
    # Три отдельных инцидента (события далеко друг от друга) и один технический.
    posted = post_events(
        client,
        student_tokens,
        busy,
        ai_event(1, "HEAD_AWAY", started_at=at(300), confidence=0.64),
        ai_event(2, "PHONE_DETECTED", started_at=at(200), confidence=0.88),
        event(3, "TAB_HIDDEN", started_at=at(100)),
        event(4, "NETWORK_LOST", source="sensor", started_at=at(50)),
    )
    assert posted.status_code == 200, posted.text
    post_events(client, other_tokens, calm, event(1, "WINDOW_BLUR", started_at=at(30)))

    rows, total = queue(client, proctor_tokens)
    assert total == 2
    by_id = {row["session_id"]: row for row in rows}
    row = by_id[busy]
    assert row["matched_incidents"] == 3
    assert row["counts"]["pending"] == 3 and row["counts"]["technical"] == 1
    assert row["top_severity"] == "high" and row["top_event_type"] == "PHONE_DETECTED"
    assert row["student_name"] and row["exam_title"] and row["attempt_number"] == 1
    assert row["risk_score"] is not None and row["last_incident_at"]

    # Фильтр по типу события и по экзамену.
    rows, total = queue(client, proctor_tokens, "?event_type=PHONE_DETECTED")
    assert total == 1 and rows[0]["session_id"] == busy and rows[0]["matched_incidents"] == 1
    _, total = queue(client, proctor_tokens, f"?exam_id={exam['exam_id']}&limit=1")
    assert total == 2
    bad = client.get("/api/v1/review/sessions?event_type=NOPE", headers=bearer(proctor_tokens))
    assert bad.status_code == 422

    # Решения: calm — полностью разобрана, busy — одно неясно, одно подтверждено.
    (blur,) = incidents_of(client, proctor_tokens, calm)
    assert review(client, proctor_tokens, blur["id"], "REJECTED", "key-calm-01").status_code == 200
    academic = [
        item for item in incidents_of(client, proctor_tokens, busy) if item["kind"] != "TECHNICAL"
    ]
    phone = next(item for item in academic if item["primary_event_type"] == "PHONE_DETECTED")
    head = next(item for item in academic if item["primary_event_type"] == "HEAD_AWAY")
    for incident_id, decision, key in (
        (phone["id"], "CONFIRMED", "key-phone-01"),
        (head["id"], "INCONCLUSIVE", "key-head-01"),
    ):
        assert review(client, proctor_tokens, incident_id, decision, key).status_code == 200

    rows, _ = queue(client, proctor_tokens)
    assert [row["session_id"] for row in rows] == [busy]
    assert rows[0]["matched_incidents"] == 1
    rows, _ = queue(client, proctor_tokens, "?bucket=inconclusive")
    assert [row["session_id"] for row in rows] == [busy]
    rows, _ = queue(client, proctor_tokens, "?bucket=resolved")
    assert [row["session_id"] for row in rows] == [calm]
    rows, _ = queue(client, proctor_tokens, "?bucket=all")
    assert {row["session_id"] for row in rows} == {busy, calm}
    assert queue(client, proctor_tokens, "?bucket=escalated")[1] == 0


def test_queue_is_scoped_to_accessible_exams(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    session_id = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    post_events(client, student_tokens, session_id, ai_event(1, "MULTIPLE_FACES"))
    # Проктор (= комиссия) видит все экзамены организации: попытка в его очереди.
    assert queue(client, proctor_tokens)[1] == 1
    # Преподаватель-коллега, не добавленный в сотрудники: ни очереди, ни сводки.
    other_teacher = login(client, "teacher-a2@example.edu")
    assert queue(client, other_teacher)[1] == 0
    denied = client.get(f"/api/v1/review/sessions/{session_id}", headers=bearer(other_teacher))
    assert denied.status_code == 404
    assert queue(client, teacher_tokens)[1] == 1
    student = client.get("/api/v1/review/sessions", headers=bearer(student_tokens))
    assert student.status_code == 403


def test_session_detail_decisions_score_visibility_and_protocol(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    add_staff(client, teacher_tokens, exam["exam_id"], "proctor-a", "PROCTOR")
    session_id = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    post_events(
        client,
        student_tokens,
        session_id,
        ai_event(1, "MULTIPLE_FACES", started_at=at(120), confidence=0.92),
        ai_event(2, "VOICE_ACTIVITY", started_at=at(20), confidence=0.58),
    )
    faces = next(
        item
        for item in incidents_of(client, proctor_tokens, session_id)
        if item["primary_event_type"] == "MULTIPLE_FACES"
    )
    confirmed = review(client, proctor_tokens, faces["id"], "CONFIRMED", "key-faces-01")
    assert confirmed.status_code == 200, confirmed.text
    submitted = client.post(
        f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens), json={}
    )
    assert submitted.status_code == 200, submitted.text

    detail = client.get(f"/api/v1/review/sessions/{session_id}", headers=bearer(proctor_tokens))
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["counts"]["total"] == 2
    assert body["counts"]["confirmed"] == 1 and body["counts"]["pending"] == 1
    assert body["duration_minutes"] == 60 and body["started_at"] and body["submitted_at"]
    assert body["top_event_type"] == "MULTIPLE_FACES"
    # Проктор = комиссия (надзор с reports.read): балл виден и ему.
    assert body["score_visible"] is True and body["score_earned"] is not None
    (decision,) = body["decisions"]
    assert decision["incident_id"] == faces["id"] and decision["decision"] == "CONFIRMED"
    assert decision["reviewer_name"] and decision["rationale"]

    teacher = client.get(
        f"/api/v1/review/sessions/{session_id}", headers=bearer(teacher_tokens)
    ).json()
    assert teacher["score_visible"] is True and teacher["score_possible"] is not None

    protocol = client.get(
        f"/api/v1/review/sessions/{session_id}/protocol.csv", headers=bearer(proctor_tokens)
    )
    assert protocol.status_code == 200, protocol.text
    assert protocol.headers["content-type"].startswith("text/csv")
    lines = protocol.text.lstrip("﻿").strip().splitlines()
    assert lines[0].startswith("student_name,exam_title,attempt_number,offset_from_start")
    assert len(lines) == 3
    assert "MULTIPLE_FACES" in lines[1] and "CONFIRMED" in lines[1] and "0.92" in lines[1]
    assert "VOICE_ACTIVITY" in lines[2]
