"""Политика долгого офлайна PAUSE (ТЗ §23): время попытки не идёт, пока нет связи."""

import asyncio
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.maintenance import finalize_expired_sessions
from app.models import AuditLog, Exam, ExamSession, SessionStatus
from app.timeutils import as_utc, utc_now
from tests.conftest import bearer
from tests.helpers_proctoring import running_session

OFFLINE = timedelta(minutes=10)


def activate_policy(client: TestClient, admin_tokens: dict[str, str], action: str) -> None:
    policy = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": f"Offline {action}", "settings": {"offline_action": action}},
    )
    assert policy.status_code == 201, policy.text
    activated = client.post(
        f"/api/v1/policies/{policy.json()['id']}/activate", headers=bearer(admin_tokens)
    )
    assert activated.status_code == 200, activated.text


def go_offline(factory: async_sessionmaker[AsyncSession], session_id: str) -> None:
    """Студент без связи 10 минут, дедлайн истёк минуту назад (worker пометил TEMP_OFFLINE)."""

    async def apply() -> None:
        now = utc_now()
        async with factory() as db:
            await db.execute(
                update(ExamSession)
                .where(ExamSession.id == session_id)
                .values(
                    status=SessionStatus.TEMP_OFFLINE,
                    last_heartbeat_at=now - OFFLINE,
                    server_deadline=now - timedelta(minutes=1),
                )
            )
            await db.commit()

    asyncio.run(apply())


def stored(factory: async_sessionmaker[AsyncSession], session_id: str) -> ExamSession:
    async def load() -> ExamSession:
        async with factory() as db:
            return (await db.scalars(select(ExamSession).where(ExamSession.id == session_id))).one()

    return asyncio.run(load())


def test_heartbeat_after_offline_extends_deadline_by_offline_time(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    activate_policy(client, admin_tokens, "PAUSE")
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    go_offline(session_factory, session_id)
    before = utc_now()

    detail = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens))
    assert detail.json()["proctoring"]["offline_action"] == "PAUSE"

    beat = client.post(f"/api/v1/sessions/{session_id}/heartbeat", headers=bearer(student_tokens))
    assert beat.status_code == 200, beat.text
    assert beat.json()["status"] == "IN_PROGRESS"
    session = stored(session_factory, session_id)
    # Дедлайн (минуту назад) + 10 минут офлайна ≈ через 9 минут.
    remaining = as_utc(session.server_deadline) - before
    assert timedelta(minutes=8) < remaining < timedelta(minutes=10)

    async def audit() -> dict:
        async with session_factory() as db:
            return (
                await db.scalars(
                    select(AuditLog.new_values).where(
                        AuditLog.action == "session.resumed", AuditLog.object_id == session_id
                    )
                )
            ).one()

    values = asyncio.run(audit())
    assert values["offline_seconds"] >= 600
    assert values["deadline_extended_seconds"] >= 600


def test_autosave_first_after_offline_is_accepted_and_resumes(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    activate_policy(client, admin_tokens, "PAUSE")
    info = running_session(client, teacher_tokens, student_tokens)
    go_offline(session_factory, info["session_id"])
    saved = client.patch(
        f"/api/v1/sessions/{info['session_id']}/answers",
        headers=bearer(student_tokens),
        json={
            "question_id": info["question_id"],
            "value": info["correct_option_id"],
            "expected_version": 0,
            "idempotency_key": "pause-autosave-0001",
        },
    )
    assert saved.status_code == 200, saved.text
    session = stored(session_factory, info["session_id"])
    assert session.status == SessionStatus.IN_PROGRESS
    assert as_utc(session.server_deadline) > utc_now() + timedelta(minutes=8)


def test_extension_is_capped_by_exam_window(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    activate_policy(client, admin_tokens, "PAUSE")
    info = running_session(client, teacher_tokens, student_tokens)
    go_offline(session_factory, info["session_id"])
    window_end = utc_now() + timedelta(minutes=3)

    async def close_window_soon() -> None:
        async with session_factory() as db:
            await db.execute(
                update(Exam).where(Exam.id == info["exam_id"]).values(ends_at=window_end)
            )
            await db.commit()

    asyncio.run(close_window_soon())
    beat = client.post(
        f"/api/v1/sessions/{info['session_id']}/heartbeat", headers=bearer(student_tokens)
    )
    assert beat.status_code == 200, beat.text
    deadline = as_utc(stored(session_factory, info["session_id"]).server_deadline)
    assert abs((deadline - window_end).total_seconds()) < 1


def test_worker_keeps_paused_attempt_until_window_closes(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    activate_policy(client, admin_tokens, "PAUSE")
    info = running_session(client, teacher_tokens, student_tokens)
    go_offline(session_factory, info["session_id"])

    async def finalize() -> int:
        async with session_factory() as db:
            return await finalize_expired_sessions(db)

    assert asyncio.run(finalize()) == 0
    assert stored(session_factory, info["session_id"]).status == SessionStatus.TEMP_OFFLINE

    async def window_closed() -> None:
        async with session_factory() as db:
            await db.execute(
                update(Exam)
                .where(Exam.id == info["exam_id"])
                .values(ends_at=utc_now() - timedelta(minutes=5))
            )
            await db.commit()

    asyncio.run(window_closed())
    assert asyncio.run(finalize()) == 1
    assert stored(session_factory, info["session_id"]).status == SessionStatus.COMPLETED


def test_continue_policy_does_not_extend_deadline(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    activate_policy(client, admin_tokens, "CONTINUE")
    info = running_session(client, teacher_tokens, student_tokens)
    go_offline(session_factory, info["session_id"])
    saved = client.patch(
        f"/api/v1/sessions/{info['session_id']}/answers",
        headers=bearer(student_tokens),
        json={
            "question_id": info["question_id"],
            "value": info["correct_option_id"],
            "expected_version": 0,
            "idempotency_key": "continue-autosave-0001",
        },
    )
    assert saved.status_code == 409
    assert saved.json()["detail"]["code"] == "SESSION_DEADLINE_PASSED"


def test_student_sees_offline_termination_minutes(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    policy = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={
            "name": "Offline terminate",
            "settings": {"offline_action": "TERMINATE", "offline_terminate_minutes": 20},
        },
    )
    assert policy.status_code == 201, policy.text
    client.post(f"/api/v1/policies/{policy.json()['id']}/activate", headers=bearer(admin_tokens))
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    block = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens)).json()[
        "proctoring"
    ]
    assert block["offline_action"] == "TERMINATE"
    assert block["offline_terminate_minutes"] == 20

    activate_policy(client, admin_tokens, "CONTINUE")
    other = running_session(client, teacher_tokens, student_tokens)["session_id"]
    block = client.get(f"/api/v1/sessions/{other}", headers=bearer(student_tokens)).json()[
        "proctoring"
    ]
    assert block["offline_terminate_minutes"] is None
