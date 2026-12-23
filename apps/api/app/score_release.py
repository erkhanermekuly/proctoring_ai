"""Когда студент видит балл и правильные ответы (решение владельца системы от 23.12.2026).

Балл — сразу после сдачи, если по попытке нет эпизодов прокторинга, ждущих решения; иначе
после решения проктора по каждому эпизоду. Решение балл не меняет, только открывает.
Правильные ответы — когда экзамен закончился для всех: ответы одного студента не должны
попасть к тем, кто ещё пишет.
"""

from collections.abc import Iterable
from datetime import datetime

from sqlalchemy import exists, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.incidents import REVIEWABLE_STATUSES
from app.models import (
    ACTIVE_SESSION_STATUSES,
    Exam,
    ExamAssignment,
    ExamSession,
    IncidentKind,
    ProctoringIncident,
    ResultsVisibility,
    Severity,
)
from app.session_rules import FINISHED_SESSION_STATUSES, results_visibility
from app.timeutils import as_utc, utc_now


async def awaiting_review(db: AsyncSession, sessions: Iterable[ExamSession]) -> set[str]:
    """id завершённых попыток, балл которых ждёт решения проктора.

    Эпизоды — те же, что в очереди проверки: «Требует проверки» и «Неоднозначно»; технические
    сбои (камера, сеть) нарушением не считаются и балл не задерживают."""
    candidates = [
        session.id
        for session in sessions
        if session.status in FINISHED_SESSION_STATUSES
        and (session.policy_snapshot or {}).get("score_after_review") is True
        and results_visibility(session) != ResultsVisibility.HIDDEN
    ]
    if not candidates:
        return set()
    return set(
        await db.scalars(
            select(ProctoringIncident.session_id)
            .where(
                ProctoringIncident.session_id.in_(candidates),
                ProctoringIncident.status.in_([str(item) for item in REVIEWABLE_STATUSES]),
                ProctoringIncident.kind != IncidentKind.TECHNICAL,
                ProctoringIncident.severity != Severity.TECHNICAL,
            )
            .distinct()
        )
    )


async def is_awaiting_review(db: AsyncSession, session: ExamSession) -> bool:
    return bool(await awaiting_review(db, [session]))


async def answers_visibility(db: AsyncSession, exam: Exam) -> tuple[bool, datetime | None]:
    """(открыты ли правильные ответы, не раньше какого времени они откроются).

    Экзамен закончился для всех, когда прошли его окно и личные сроки повторного доступа и
    никто не пишет (дополнительное время и возобновлённые попытки идут и после окна)."""
    now = utc_now()
    personal = await db.scalar(
        select(func.max(ExamAssignment.access_until)).where(ExamAssignment.exam_id == exam.id)
    )
    ends_at = as_utc(exam.ends_at)
    if personal is not None:
        ends_at = max(ends_at, as_utc(personal))
    if ends_at > now:
        return False, ends_at
    writing = await db.scalar(
        select(
            exists().where(
                ExamSession.exam_id == exam.id,
                ExamSession.status.in_([str(item) for item in ACTIVE_SESSION_STATUSES]),
            )
        )
    )
    return not writing, None
