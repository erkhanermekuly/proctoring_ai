import asyncio
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.broker import MemoryBroker, student_channel
from app.maintenance import (
    apply_offline_policy,
    finalize_expired_sessions,
    mark_offline_sessions,
)
from app.models import AuditLog, ExamSession, SessionStatus
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, start_session


def prepare(client: TestClient, teacher_tokens, student_tokens) -> tuple[str, str]:  # noqa: ANN001
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    return session_id, exam["question_id"]


def correct_option(client: TestClient, student_tokens, session_id: str) -> str:  # noqa: ANN001
    """id варианта «4» (канонический value SINGLE_CHOICE — id варианта)."""
    detail = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens))
    options = detail.json()["exam"]["questions"][0]["options"]
    return next(option["id"] for option in options if option["text"] == "4")


def move_deadline(session_factory, session_id: str, delta: timedelta) -> None:  # noqa: ANN001
    async def run() -> None:
        async with session_factory() as db:
            await db.execute(
                update(ExamSession)
                .where(ExamSession.id == session_id)
                .values(server_deadline=utc_now() + delta)
            )
            await db.commit()

    asyncio.run(run())


def test_autosave_is_rejected_after_deadline_with_grace(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    session_id, question_id = prepare(client, teacher_tokens, student_tokens)
    payload = {
        "question_id": question_id,
        "value": correct_option(client, student_tokens, session_id),
        "expected_version": 0,
        "idempotency_key": "late-answer-0001",
    }
    # В пределах grace (60 с) сохранение принимается.
    move_deadline(session_factory, session_id, timedelta(seconds=-10))
    within_grace = client.patch(
        f"/api/v1/sessions/{session_id}/answers", headers=bearer(student_tokens), json=payload
    )
    assert within_grace.status_code == 200
    move_deadline(session_factory, session_id, timedelta(minutes=-5))
    late = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(student_tokens),
        json={**payload, "expected_version": 1, "idempotency_key": "late-answer-0002"},
    )
    assert late.status_code == 409
    assert late.json()["detail"]["code"] == "SESSION_DEADLINE_PASSED"
    events = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={
            "events": [
                {
                    "sequence_number": 1,
                    "event_type": "TAB_HIDDEN",
                    "source": "browser",
                    "started_at": utc_now().isoformat(),
                    "payload": {},
                }
            ]
        },
    )
    assert events.status_code == 409

    # Поздний submit до прихода worker'а принимается, задержка попадает в аудит.
    submitted = client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200
    assert submitted.json()["status"] == "COMPLETED"
    assert submitted.json()["score_earned"] == 1

    async def audit_late() -> int:
        async with session_factory() as db:
            log = await db.scalar(
                select(AuditLog).where(
                    AuditLog.action == "session.submitted", AuditLog.object_id == session_id
                )
            )
            return int(log.new_values["late_by_seconds"])

    assert asyncio.run(audit_late()) >= 290


def test_worker_finalizes_expired_sessions(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    broker: MemoryBroker,
) -> None:
    session_id, question_id = prepare(client, teacher_tokens, student_tokens)
    saved = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(student_tokens),
        json={
            "question_id": question_id,
            "value": correct_option(client, student_tokens, session_id),
            "expected_version": 0,
            "idempotency_key": "worker-answer-0001",
        },
    )
    assert saved.status_code == 200
    move_deadline(session_factory, session_id, timedelta(minutes=-2))

    async def run_worker() -> tuple[int, ExamSession, str | None]:
        async with session_factory() as db:
            count = await finalize_expired_sessions(db)
            session = await db.get(ExamSession, session_id)
            log = await db.scalar(
                select(AuditLog.action).where(
                    AuditLog.object_id == session_id, AuditLog.action == "session.auto_submitted"
                )
            )
            return count, session, log

    count, session, log = asyncio.run(run_worker())
    assert count == 1
    assert session.status == SessionStatus.COMPLETED
    assert session.grading_status == "GRADED"
    assert float(session.score_earned) == 1.0
    assert session.submitted_at == session.server_deadline
    assert log == "session.auto_submitted"
    assert any(
        channel == student_channel(session_id) and message["type"] == "session.status"
        for channel, message in broker.published
    )
    # Повторный прогон ничего не находит; submit студента идемпотентен (ТЗ §17): сессия уже
    # завершена worker'ом — возвращается сохранённый результат, а не 409.
    assert asyncio.run(run_worker())[0] == 0
    late_submit = client.post(
        f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens)
    )
    assert late_submit.status_code == 200
    assert late_submit.json()["status"] == "COMPLETED"
    assert late_submit.json()["submitted_at"] == session.server_deadline.isoformat().replace(
        "+00:00", "Z"
    )


def test_offline_detection_and_policy_termination(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    admin_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    policy = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={
            "name": "Строгая",
            "mode": "HYBRID",
            "risk_profile": "STRICT",
            "settings": {"offline_action": "TERMINATE", "offline_terminate_minutes": 2},
        },
    )
    client.post(f"/api/v1/policies/{policy.json()['id']}/activate", headers=bearer(admin_tokens))
    session_id, _ = prepare(client, teacher_tokens, student_tokens)

    async def age_heartbeat(minutes: int) -> None:
        async with session_factory() as db:
            await db.execute(
                update(ExamSession)
                .where(ExamSession.id == session_id)
                .values(last_heartbeat_at=utc_now() - timedelta(minutes=minutes))
            )
            await db.commit()

    async def cycle() -> tuple[int, int, str]:
        async with session_factory() as db:
            offline = await mark_offline_sessions(db)
            terminated = await apply_offline_policy(db)
            session = await db.get(ExamSession, session_id)
            return offline, terminated, session.status

    asyncio.run(age_heartbeat(0))
    assert asyncio.run(cycle()) == (0, 0, SessionStatus.IN_PROGRESS)
    asyncio.run(age_heartbeat(1))
    offline, terminated, status = asyncio.run(cycle())
    assert (offline, status) == (1, SessionStatus.TEMP_OFFLINE)
    # Heartbeat возвращает сессию в работу — потеря сети сама по себе не нарушение.
    heartbeat = client.post(
        f"/api/v1/sessions/{session_id}/heartbeat", headers=bearer(student_tokens)
    )
    assert heartbeat.json()["status"] == "IN_PROGRESS"
    asyncio.run(age_heartbeat(3))
    offline, terminated, status = asyncio.run(cycle())
    assert (offline, terminated, status) == (1, 1, SessionStatus.TERMINATED)
