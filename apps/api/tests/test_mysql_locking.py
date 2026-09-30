"""Блокировки InnoDB (только MySQL): приложение работает на REPEATABLE READ по умолчанию.

В RR блокирующее чтение ставит next-key/gap-блокировки: (1) запрос worker'а без
селективного индекса блокирует ВСЕ сессии на время транзакции; (2) «SELECT … FOR UPDATE
отсутствующей строки → INSERT» у двух РАЗНЫХ студентов, чьи ключи попали в один gap,
заканчивается deadlock 1213 (OperationalError не перехватывается → 500). На READ
COMMITTED (create_async_engine(..., isolation_level="READ COMMITTED") в app/db.py) все три
теста проходят — conftest берёт уровень изоляции из боевого engine.
"""

import asyncio
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select, text, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

import app.maintenance as maintenance
from app.models import (
    OPEN_INCIDENT_STATUSES,
    AnswerRevision,
    ExamSession,
    ProctoringIncident,
    Severity,
    StudentAnswer,
)
from app.timeutils import utc_now
from tests.conftest import IS_MYSQL, login
from tests.helpers import assign, create_published_exam, start_session

pytestmark = pytest.mark.skipif(not IS_MYSQL, reason="needs TEST_DATABASE_URL (MySQL 8)")


def two_running_sessions(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> tuple[str, str, str]:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    other = login(client, "student-a2@example.edu")
    first = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )["session_id"]
    second = start_session(
        client, other, assign(client, teacher_tokens, exam["exam_id"], "student-a2")
    )["session_id"]
    return first, second, exam["question_id"]


def test_worker_finalize_does_not_lock_unrelated_sessions(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """maintenance.py:65-94: пока worker оценивает просроченную сессию, heartbeat/autosave
    ДРУГОЙ, ещё идущей сессии (SELECT … FOR UPDATE по PK) не должен ждать."""
    expired, running, _ = two_running_sessions(client, teacher_tokens, student_tokens)
    outcome: dict[str, str] = {}
    real_grade = maintenance.grade_session

    async def grade_while_probing(db: AsyncSession, session: ExamSession) -> None:
        async with session_factory() as other:
            await other.execute(text("SET SESSION innodb_lock_wait_timeout = 2"))
            try:
                await other.scalar(
                    select(ExamSession.id).where(ExamSession.id == running).with_for_update()
                )
                outcome["running_session_lock"] = "acquired"
            except OperationalError as exc:
                outcome["running_session_lock"] = f"blocked: {exc.orig}"
            await other.rollback()
        await real_grade(db, session)

    async def run() -> int:
        async with session_factory() as db:
            await db.execute(
                update(ExamSession)
                .where(ExamSession.id == expired)
                .values(server_deadline=utc_now() - timedelta(minutes=10))
            )
            await db.commit()
            return await maintenance.finalize_expired_sessions(db)

    monkeypatch.setattr(maintenance, "grade_session", grade_while_probing)
    assert asyncio.run(run()) == 1
    assert outcome["running_session_lock"] == "acquired"


async def concurrently_after_locks(steps_lock, steps_insert) -> list[BaseException | None]:  # noqa: ANN001
    """Обе транзакции сначала выполняют свои блокирующие чтения, затем параллельно INSERT."""
    for step in steps_lock:
        await step()
    return await asyncio.gather(*(step() for step in steps_insert), return_exceptions=True)


def test_first_answers_of_two_students_do_not_deadlock(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """session_api.py:443-517 (первое автосохранение вопроса): lock сессии → SELECT ответа
    FOR UPDATE (строки ещё нет → gap lock) → INSERT. Разные студенты не должны мешать
    друг другу."""
    first, second, question_id = two_running_sessions(client, teacher_tokens, student_tokens)

    async def run() -> list[BaseException | None]:
        async with session_factory() as a, session_factory() as b:

            def lock(db: AsyncSession, session_id: str):  # noqa: ANN202
                async def step() -> None:
                    await db.scalar(
                        select(ExamSession).where(ExamSession.id == session_id).with_for_update()
                    )
                    await db.scalar(
                        select(StudentAnswer)
                        .where(
                            StudentAnswer.session_id == session_id,
                            StudentAnswer.question_id == question_id,
                        )
                        .with_for_update()
                    )

                return step

            def insert(db: AsyncSession, session_id: str):  # noqa: ANN202
                async def step() -> None:
                    now = utc_now()
                    db.add(
                        StudentAnswer(
                            session_id=session_id,
                            question_id=question_id,
                            value_json=1,
                            version=1,
                            server_timestamp=now,
                        )
                    )
                    db.add(
                        AnswerRevision(
                            session_id=session_id,
                            question_id=question_id,
                            value_json=1,
                            version=1,
                            idempotency_key=f"first-{session_id[:8]}",
                            server_timestamp=now,
                        )
                    )
                    await db.commit()

                return step

            return await concurrently_after_locks(
                [lock(a, first), lock(b, second)], [insert(a, first), insert(b, second)]
            )

    assert asyncio.run(run()) == [None, None]


def test_first_incidents_of_two_sessions_do_not_deadlock(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """incidents.py:39-68: поиск открытого инцидента FOR UPDATE (его ещё нет → gap lock на
    ix_incidents_session_time) → INSERT нового. Первые события двух студентов в начале
    экзамена — штатная ситуация."""
    first, second, _ = two_running_sessions(client, teacher_tokens, student_tokens)
    now = utc_now()

    async def run() -> list[BaseException | None]:
        async with session_factory() as a, session_factory() as b:

            def lock(db: AsyncSession, session_id: str):  # noqa: ANN202
                async def step() -> None:
                    await db.scalar(
                        select(ProctoringIncident)
                        .where(
                            ProctoringIncident.session_id == session_id,
                            ProctoringIncident.organization_id == "org-a",
                            ProctoringIncident.status.in_([str(s) for s in OPEN_INCIDENT_STATUSES]),
                            ProctoringIncident.ended_at >= now - timedelta(seconds=15),
                            ProctoringIncident.started_at <= now + timedelta(seconds=15),
                            ProctoringIncident.severity != Severity.TECHNICAL,
                        )
                        .order_by(ProctoringIncident.ended_at.desc())
                        .with_for_update()
                    )

                return step

            def insert(db: AsyncSession, session_id: str):  # noqa: ANN202
                async def step() -> None:
                    db.add(
                        ProctoringIncident(
                            organization_id="org-a",
                            session_id=session_id,
                            severity="medium",
                            title="Tab Hidden",
                            started_at=now,
                            ended_at=now,
                            event_count=1,
                        )
                    )
                    await db.commit()

                return step

            return await concurrently_after_locks(
                [lock(a, first), lock(b, second)], [insert(a, first), insert(b, second)]
            )

    assert asyncio.run(run()) == [None, None]
