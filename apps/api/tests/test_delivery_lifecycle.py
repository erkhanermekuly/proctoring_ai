"""Назначения, создание попытки, старт с дополнительным временем, идемпотентная сдача (F2b)."""

import asyncio
from datetime import datetime, timedelta

from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.broker import MemoryBroker, review_channel, student_channel
from app.maintenance import finalize_expired_sessions
from app.models import AuditLog
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign
from tests.helpers_delivery import (
    autosave,
    create_bank,
    create_exam,
    create_question,
    detail,
    load_session,
    make_ready,
    open_session,
    set_assignment,
    set_exam,
    set_session,
    start,
)


def parse(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def published_exam(client: TestClient, tokens: dict[str, str], **options) -> tuple[str, str]:  # noqa: ANN003
    bank_id = create_bank(client, tokens)
    question_id = create_question(client, tokens, bank_id, "TRUE_FALSE")["id"]
    return create_exam(client, tokens, [question_id], **options), question_id


def test_assignment_list_reports_start_state_and_rules(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam_id, _ = published_exam(
        client, teacher_tokens, starts_in=timedelta(hours=1), ends_in=timedelta(hours=3)
    )
    set_exam(session_factory, exam_id, allowed_materials="Calculator")
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    set_assignment(session_factory, assignment_id, extra_time_minutes=15)
    listed = client.get("/api/v1/me/assignments", headers=bearer(student_tokens))
    assert listed.status_code == 200
    item = listed.json()[0]
    assert item["can_start"] is False
    assert item["start_blocked_reason"] == "NOT_STARTED"
    assert item["server_time"].endswith("Z")
    assert item["exam"]["allowed_materials"] == "Calculator"
    assert item["exam"]["results_visibility"] == "IMMEDIATE"
    assert item["extra_time_minutes"] == 15
    assert "questions" not in item["exam"] and "created_by" not in item["exam"]

    early = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    )
    assert early.status_code == 409
    error = early.json()["detail"]
    assert error["code"] == "EXAM_NOT_STARTED"
    assert error["starts_at"].endswith("Z") and error["server_time"].endswith("Z")

    set_exam(session_factory, exam_id, starts_at=utc_now() - timedelta(minutes=1))
    ready = client.get("/api/v1/me/assignments", headers=bearer(student_tokens)).json()[0]
    assert ready["can_start"] is True and ready["start_blocked_reason"] is None


def test_start_deadline_uses_extra_time_and_matches_stored_value(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam_id, _ = published_exam(client, teacher_tokens, duration_minutes=60)
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    set_assignment(session_factory, assignment_id, extra_time_minutes=30)
    session_id = open_session(client, student_tokens, assignment_id)
    before = utc_now()
    started = start(client, student_tokens, session_id)
    deadline = parse(started["server_deadline"])
    assert timedelta(minutes=89) < deadline - before < timedelta(minutes=91)
    stored = load_session(session_factory, session_id).server_deadline
    assert deadline == stored
    assert (
        detail(client, student_tokens, session_id)["server_deadline"] == started["server_deadline"]
    )
    assert detail(client, student_tokens, session_id)["extra_time_minutes"] == 30

    again = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert again.status_code == 200
    assert again.json()["server_deadline"] == started["server_deadline"]


def test_deadline_is_capped_by_window_end_plus_extra_time(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam_id, _ = published_exam(client, teacher_tokens, duration_minutes=60)
    # Окно заканчивается раньше, чем истекла бы длительность попытки.
    set_exam(session_factory, exam_id, ends_at=utc_now() + timedelta(minutes=30))
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    set_assignment(session_factory, assignment_id, extra_time_minutes=10)
    session_id = open_session(client, student_tokens, assignment_id)
    started = start(client, student_tokens, session_id)
    exam_view = detail(client, student_tokens, session_id)["exam"]
    expected = parse(exam_view["ends_at"]) + timedelta(minutes=10)
    assert parse(started["server_deadline"]) == expected


def test_submit_is_idempotent_audited_and_published(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    broker: MemoryBroker,
) -> None:
    exam_id, question_id = published_exam(client, teacher_tokens)
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    session_id = open_session(client, student_tokens, assignment_id)
    start(client, student_tokens, session_id)
    assert any(
        channel == review_channel(session_id)
        and message["type"] == "session.status"
        and message["payload"]["status"] == "IN_PROGRESS"
        for channel, message in broker.published
    )
    assert autosave(
        client, student_tokens, session_id, question_id, True, key="sub-0001"
    ).is_success
    first = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert first.status_code == 200
    assert first.json()["status"] == "COMPLETED"
    # Только автопроверяемый вопрос: GRADED — балл виден (AFTER_GRADING).
    assert first.json()["score_earned"] == 1
    replay = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert replay.status_code == 200
    assert replay.json() == first.json()
    for channel in (student_channel(session_id), review_channel(session_id)):
        assert any(
            target == channel and message["payload"]["status"] == "COMPLETED"
            for target, message in broker.published
        )

    async def audit() -> list[dict]:
        async with session_factory() as db:
            rows = await db.scalars(
                select(AuditLog.new_values).where(
                    AuditLog.object_id == session_id, AuditLog.action == "session.submitted"
                )
            )
            return list(rows)

    logs = asyncio.run(audit())
    assert len(logs) == 1
    assert logs[0]["score_earned"] == 1 and logs[0]["score_possible"] == 1
    assert logs[0]["grading_status"] == "GRADED"

    listed = client.get("/api/v1/me/assignments", headers=bearer(student_tokens)).json()[0]
    assert listed["start_blocked_reason"] == "NO_ATTEMPTS_LEFT"
    assert listed["last_session"]["id"] == session_id
    assert listed["last_session"]["score_earned"] == 1


def test_submit_after_worker_finalized_returns_stored_result(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam_id, _ = published_exam(client, teacher_tokens)
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    session_id = open_session(client, student_tokens, assignment_id)
    start(client, student_tokens, session_id)
    set_session(session_factory, session_id, server_deadline=utc_now() - timedelta(minutes=5))

    async def finalize() -> int:
        async with session_factory() as db:
            return await finalize_expired_sessions(db)

    assert asyncio.run(finalize()) == 1
    late = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert late.status_code == 200
    assert late.json()["status"] == "COMPLETED"


def test_lifecycle_errors_use_codes(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    exam_id, _ = published_exam(client, teacher_tokens)
    assignment_id = assign(client, teacher_tokens, exam_id, "student-a")
    session_id = open_session(client, student_tokens, assignment_id)
    not_ready = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert not_ready.status_code == 409
    assert not_ready.json()["detail"]["code"] == "SESSION_NOT_READY"
    early_submit = client.post(
        f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens)
    )
    assert early_submit.json()["detail"]["code"] == "SESSION_NOT_SUBMITTABLE"
    no_consent = client.post(
        f"/api/v1/sessions/{session_id}/system-check",
        headers=bearer(student_tokens),
        json={
            "camera": True,
            "microphone": True,
            "screen_share": True,
            "browser_supported": True,
            "network_ok": True,
            "performance_ok": True,
        },
    )
    assert no_consent.json()["detail"]["code"] == "CONSENT_REQUIRED"
    make_ready(client, student_tokens, session_id)
    missing = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": "nope"}
    )
    assert missing.status_code == 404
    assert missing.json()["detail"]["code"] == "ASSIGNMENT_NOT_FOUND"
