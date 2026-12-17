"""Аналитика (GET /reports/overview) и ИИ-центр (GET /admin/ai/status): только чтение,
реальные агрегаты в области отчётов пользователя."""

import hashlib
from datetime import timedelta

from fastapi.testclient import TestClient

from app.timeutils import utc_now
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, event, start_session
from tests.helpers_proctoring import ai_event, post_events, review

JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"


def overview(client: TestClient, tokens: dict[str, str], **params: object):  # noqa: ANN201
    return client.get("/api/v1/reports/overview", headers=bearer(tokens), params=params)


def two_attempts(client: TestClient, teacher_tokens: dict[str, str]) -> dict:
    """Экзамен преподавателя A с двумя попытками: телефон у student-a, вкладка у student-a2."""
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    first = start_session(
        client,
        login(client, "student-a@example.edu"),
        assign(client, teacher_tokens, exam["exam_id"], "student-a"),
    )["session_id"]
    second_tokens = login(client, "student-a2@example.edu")
    second = start_session(
        client, second_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a2")
    )["session_id"]
    student_tokens = login(client, "student-a@example.edu")
    assert (
        post_events(client, student_tokens, first, ai_event(1, "PHONE_DETECTED")).status_code == 200
    )
    assert post_events(client, second_tokens, second, event(1, "TAB_HIDDEN")).status_code == 200
    incidents = {}
    for session_id in (first, second):
        rows = client.get(
            f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
        ).json()
        assert len(rows) == 1
        incidents[session_id] = rows[0]["id"]
    return {**exam, "first": first, "second": second, "incidents": incidents}


def test_overview_totals_decisions_and_top_risks(
    client: TestClient, teacher_tokens: dict[str, str]
) -> None:
    data = two_attempts(client, teacher_tokens)
    group = client.post(
        "/api/v1/admin/groups", headers=bearer(teacher_tokens), json={"name": "ИС-22"}
    ).json()
    added = client.post(
        f"/api/v1/admin/groups/{group['id']}/members",
        headers=bearer(teacher_tokens),
        json={"user_ids": ["student-a"]},
    )
    assert added.status_code == 200, added.text
    confirmed = review(
        client, teacher_tokens, data["incidents"][data["first"]], "CONFIRMED", "analytics-001"
    )
    assert confirmed.status_code == 200, confirmed.text
    rejected = review(
        client, teacher_tokens, data["incidents"][data["second"]], "REJECTED", "analytics-002"
    )
    assert rejected.status_code == 200, rejected.text

    response = overview(client, teacher_tokens)
    assert response.status_code == 200, response.text
    body = response.json()
    totals = body["totals"]
    assert totals["exams_held"] == 1
    assert totals["attempts"] == 2
    assert totals["attempts_without_technical"] == 2
    assert totals["ai_flags"] == 2
    assert totals["confirmed_violations"] == 1
    assert totals["violations_per_100"] == 50.0
    assert totals["ai_flags_per_100"] == 100.0
    assert totals["trust_sample"] == 2
    assert 0 <= totals["trust_average"] < 100
    assert body["previous"]["attempts"] == 0
    assert body["decisions"] == {"confirmed": 1, "rejected": 1, "inconclusive": 0, "pending": 0}
    types = {row["event_type"]: row for row in body["flag_types"]}
    assert types["PHONE_DETECTED"]["confirmed"] == 1
    assert types["TAB_HIDDEN"]["rejected"] == 1
    # Недельный ряд покрывает период (30 дней → 5–6 недель), попытки — в последней неделе.
    assert 5 <= len(body["weeks"]) <= 6
    assert sum(week["attempts"] for week in body["weeks"]) == 2
    assert body["weeks"][-1]["violations_per_100"] == 50.0
    # Экзамен × группа: строка с нарушением (группа ИС-22) — первой.
    top = body["top_risks"]
    assert body["top_risks_total"] == 2
    assert top[0]["group_name"] == "ИС-22" and top[0]["violation_rate"] == 1.0
    assert top[1]["group_id"] is None and top[1]["violation_rate"] == 0.0
    assert top[0]["exam_title"] == "Mathematics Exam"
    assert {"id": group["id"], "name": "ИС-22"} in body["groups"]
    assert body["human_review_required"] is True

    by_group = overview(client, teacher_tokens, group_id=group["id"]).json()
    assert by_group["totals"]["attempts"] == 1
    assert by_group["totals"]["confirmed_violations"] == 1
    by_exam = overview(client, teacher_tokens, exam_id=data["exam_id"]).json()
    assert by_exam["totals"]["attempts"] == 2


def test_overview_scope_follows_report_permissions(
    client: TestClient,
    teacher_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    data = two_attempts(client, teacher_tokens)
    # Чужой преподаватель не видит попыток, а экзамен для него не существует.
    assert overview(client, other_teacher_tokens).json()["totals"]["attempts"] == 0
    hidden = overview(client, other_teacher_tokens, exam_id=data["exam_id"])
    assert hidden.status_code == 404
    assert hidden.json()["detail"]["code"] == "EXAM_NOT_FOUND"
    # Проктор и комиссия — надзор: видят все экзамены организации.
    assert overview(client, proctor_tokens).json()["totals"]["attempts"] == 2
    committee = login(client, "committee-a@example.edu")
    assert overview(client, committee).json()["totals"]["attempts"] == 2
    missing = overview(client, teacher_tokens, group_id="no-such-group")
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == "GROUP_NOT_FOUND"


def test_overview_period_and_validation(client: TestClient, teacher_tokens: dict[str, str]) -> None:
    two_attempts(client, teacher_tokens)
    today = utc_now().date()
    past = overview(
        client,
        teacher_tokens,
        date_from=str(today - timedelta(days=20)),
        date_to=str(today - timedelta(days=10)),
    ).json()
    assert past["totals"]["attempts"] == 0
    assert past["totals"]["violations_per_100"] is None
    assert past["totals"]["trust_average"] is None
    # Попытки сегодняшнего дня — «предыдущий период» для периода, начинающегося завтра.
    future = overview(
        client,
        teacher_tokens,
        date_from=str(today + timedelta(days=1)),
        date_to=str(today + timedelta(days=1)),
    ).json()
    assert future["previous"]["attempts"] == 2
    assert future["previous_from"] == str(today)
    for params in (
        {"date_from": str(today), "date_to": str(today - timedelta(days=1))},
        {"date_from": str(today - timedelta(days=400)), "date_to": str(today)},
    ):
        invalid = overview(client, teacher_tokens, **params)
        assert invalid.status_code == 422
        assert invalid.json()["detail"]["code"] == "ANALYTICS_RANGE_INVALID"
    shifted = overview(client, teacher_tokens, utc_offset_minutes=300).json()
    assert shifted["totals"]["attempts"] == 2
    assert overview(client, teacher_tokens, utc_offset_minutes=5000).status_code == 422


def test_ai_status_reports_real_state(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    data = two_attempts(client, teacher_tokens)
    heartbeat = client.post(
        f"/api/v1/sessions/{data['first']}/heartbeat",
        headers=bearer(student_tokens),
        json={"sensors": {"camera": "active", "microphone": "active", "ai_engine": "wasm"}},
    )
    assert heartbeat.status_code == 200, heartbeat.text
    identity_exam = create_published_exam(
        client, teacher_tokens, with_essay=False, requires_identity_check=True
    )
    second_tokens = login(client, "student-a2@example.edu")
    pending = start_session(
        client,
        second_tokens,
        assign(client, teacher_tokens, identity_exam["exam_id"], "student-a2"),
    )
    captured = client.put(
        f"/api/v1/sessions/{pending['session_id']}/identity-check",
        headers={
            **bearer(second_tokens),
            "Content-Type": "image/jpeg",
            "X-Content-Sha256": hashlib.sha256(JPEG).hexdigest(),
        },
        content=JPEG,
    )
    assert captured.status_code == 200, captured.text

    assert client.get("/api/v1/admin/ai/status", headers=bearer(teacher_tokens)).status_code == 403
    response = client.get("/api/v1/admin/ai/status", headers=bearer(admin_tokens))
    assert response.status_code == 200, response.text
    body = response.json()
    checks = {item["name"]: item["status"] for item in body["checks"]}
    assert checks["database"] == "ok" and checks["face_engine"] == "ok"
    assert checks["storage"] == "ok"
    # Redis в тестах недоступен (закрытый порт): статус честно «degraded».
    assert checks["redis"] == "error" and body["status"] == "degraded"
    assert body["face_engine"]["available"] is True
    assert body["face_engine"]["model_version"] == "fake-face-v1"
    assert body["risk_rules"]["version"] == "risk-rules-v2"
    assert body["active_attempts"] == 2
    assert body["sensors"]["reported"] == 1 and body["sensors"]["camera"] == 1
    assert body["sensors"]["ai_engines"] == {"wasm": 1}
    assert body["events_last_hour"] == 2
    assert body["events_last_hour_by_source"] == {"client_ai": 1, "browser": 1}
    assert sum(bucket["ai"] + bucket["browser"] for bucket in body["throughput"]) == 2
    assert len(body["throughput"]) == 6
    assert body["identity_last_24h"] == {
        "total": 1,
        "match": 0,
        "mismatch": 0,
        "manual_review": 1,
    }
    assert body["open_incidents"] == 2
    kinds = [(entry["kind"], entry["student_name"]) for entry in body["log"]]
    assert ("identity", "Student A2") in kinds
    assert ("event", "Student A") in kinds
    event_entry = next(entry for entry in body["log"] if entry["event_type"] == "PHONE_DETECTED")
    assert event_entry["source"] == "client_ai" and event_entry["exam_title"] == "Mathematics Exam"
