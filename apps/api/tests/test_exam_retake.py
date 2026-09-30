"""Повторный доступ к экзамену: новая попытка для тех, кто уже прошёл, с аудитом и личным сроком."""

import asyncio
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app import maintenance
from app.models import AuditLog, Exam, ExamSession, SessionStatus
from app.timeutils import as_utc, utc_now
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, iso, start_session

REASON = "Пересдача по заявлению студента, согласовано с кафедрой."


def my_assignment(client: TestClient, tokens: dict[str, str], assignment_id: str) -> dict:
    items = client.get("/api/v1/me/assignments", headers=bearer(tokens)).json()
    return next(item for item in items if item["id"] == assignment_id)


def retake(client: TestClient, tokens: dict[str, str], exam_id: str, ids: list[str], **extra):  # noqa: ANN003, ANN201
    return client.post(
        f"/api/v1/exams/{exam_id}/assignments/retake",
        headers=bearer(tokens),
        json={"assignment_ids": ids, "reason": REASON, **extra},
    )


def finished_attempt(client: TestClient, teacher: dict, student: dict) -> tuple[dict, str, str]:
    exam = create_published_exam(client, teacher, with_essay=False)
    assignment_id = assign(client, teacher, exam["exam_id"], "student-a")
    session_id = start_session(client, student, assignment_id)["session_id"]
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student))
    assert submitted.status_code == 200, submitted.text
    return exam, assignment_id, session_id


def test_teacher_grants_new_attempt_to_student_who_finished(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam, assignment_id, first_session = finished_attempt(client, teacher_tokens, student_tokens)
    exam_id = exam["exam_id"]
    before = my_assignment(client, student_tokens, assignment_id)
    assert before["start_blocked_reason"] == "NO_ATTEMPTS_LEFT"
    untouched = assign(client, teacher_tokens, exam_id, "student-a2")

    assert retake(client, student_tokens, exam_id, [assignment_id]).status_code == 403
    short = client.post(
        f"/api/v1/exams/{exam_id}/assignments/retake",
        headers=bearer(teacher_tokens),
        json={"assignment_ids": [assignment_id], "reason": "надо"},
    )
    assert short.status_code == 422

    granted = retake(client, teacher_tokens, exam_id, [assignment_id, untouched, "missing"])
    assert granted.status_code == 200, granted.text
    body = granted.json()
    assert [row["id"] for row in body["granted"]] == [assignment_id]
    assert body["granted"][0]["attempts_allowed"] == 2
    assert body["granted"][0]["extra_attempts"] == 1
    assert {item["assignment_id"]: item["reason"] for item in body["skipped"]} == {
        untouched: "NOT_ATTEMPTED",
        "missing": "NOT_FOUND",
    }

    after = my_assignment(client, student_tokens, assignment_id)
    assert after["can_start"] is True
    assert after["exam"]["max_attempts"] == 2
    second_session = start_session(client, student_tokens, assignment_id)["session_id"]
    assert second_session != first_session

    # Пока новая попытка открыта, повторно выдать нельзя; после сдачи лимит снова исчерпан.
    busy = retake(client, teacher_tokens, exam_id, [assignment_id]).json()
    assert busy["skipped"] == [{"assignment_id": assignment_id, "reason": "SESSION_OPEN"}]
    client.post(f"/api/v1/sessions/{second_session}/submit", headers=bearer(student_tokens))
    assert my_assignment(client, student_tokens, assignment_id)["start_blocked_reason"] == (
        "NO_ATTEMPTS_LEFT"
    )

    async def audit() -> tuple[dict, dict]:
        async with session_factory() as db:
            row = (
                await db.execute(
                    select(AuditLog.old_values, AuditLog.new_values).where(
                        AuditLog.action == "exam.retake_granted",
                        AuditLog.object_id == assignment_id,
                    )
                )
            ).one()
            return row[0], row[1]

    old_values, new_values = asyncio.run(audit())
    assert old_values["attempts_allowed"] == 1
    assert new_values["attempts_allowed"] == 2
    assert new_values["reason"] == REASON


def test_closed_window_needs_personal_deadline_that_limits_the_attempt(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    exam, assignment_id, _ = finished_attempt(client, teacher_tokens, student_tokens)
    exam_id = exam["exam_id"]

    async def close_window() -> None:
        async with session_factory() as db:
            await db.execute(
                update(Exam)
                .where(Exam.id == exam_id)
                .values(ends_at=utc_now() - timedelta(minutes=1))
            )
            await db.commit()

    asyncio.run(close_window())
    missing = retake(client, teacher_tokens, exam_id, [assignment_id])
    assert missing.status_code == 422
    assert missing.json()["detail"]["code"] == "ACCESS_UNTIL_REQUIRED"
    past = retake(
        client,
        teacher_tokens,
        exam_id,
        [assignment_id],
        access_until=iso(utc_now() - timedelta(hours=1)),
    )
    assert past.json()["detail"]["code"] == "ACCESS_UNTIL_INVALID"

    until = utc_now() + timedelta(minutes=30)
    granted = retake(client, teacher_tokens, exam_id, [assignment_id], access_until=iso(until))
    assert granted.status_code == 200, granted.text
    assert granted.json()["granted"][0]["access_until"] is not None

    summary = my_assignment(client, student_tokens, assignment_id)
    assert summary["can_start"] is True
    created = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment_id}
    )
    assert created.status_code == 201, created.text
    session_id = created.json()["id"]

    # Неначатая попытка по личному сроку не закрывается, хотя окно экзамена прошло.
    async def stale() -> int:
        async with session_factory() as db:
            return await maintenance.close_stale_sessions(db)

    assert asyncio.run(stale()) == 0

    for step, body in (
        ("consent", {"accepted": True, "policy_version": "1.0"}),
        (
            "system-check",
            {
                "camera": True,
                "microphone": True,
                "screen_share": False,
                "browser_supported": True,
                "network_ok": True,
                "performance_ok": True,
                "details": {"source": "test"},
            },
        ),
    ):
        assert client.post(
            f"/api/v1/sessions/{session_id}/{step}", headers=bearer(student_tokens), json=body
        ).status_code in {200, 204}
    begun = client.post(f"/api/v1/sessions/{session_id}/start", headers=bearer(student_tokens))
    assert begun.status_code == 200, begun.text

    async def deadline() -> object:
        async with session_factory() as db:
            session = await db.get(ExamSession, session_id)
            assert session is not None
            assert session.status == SessionStatus.IN_PROGRESS
            return session.server_deadline

    # Дедлайн ограничен личным сроком (экзамен длится 60 минут, срок — 30).
    assert as_utc(asyncio.run(deadline())) <= until + timedelta(seconds=1)
