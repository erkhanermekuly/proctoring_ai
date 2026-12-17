"""Общая логика закрытия сессии: безопасное автооценивание (API завершения и worker)."""

import logging
from collections.abc import Awaitable, Callable

from sqlalchemy.ext.asyncio import AsyncSession

from app.grading import grade_session
from app.models import ExamSession, GradingStatus

logger = logging.getLogger(__name__)
Grader = Callable[[AsyncSession, ExamSession], Awaitable[None]]


async def grade_safely(
    db: AsyncSession, session: ExamSession, grader: Grader = grade_session
) -> bool:
    """Автооценивание в savepoint. Сбой на данных одной сессии (например, ответ неверной
    формы) не мешает её закрыть: ответы остаются для ручной проверки (PENDING_MANUAL).
    Возвращает True, если автооценивание прошло."""
    session_id = session.id
    try:
        async with db.begin_nested():
            await grader(db, session)
        return True
    except Exception:  # noqa: BLE001 - данные студента не должны ронять закрытие сессии
        logger.exception("automatic grading failed for session %s", session_id)
        # Откат savepoint истекает изменённые объекты: перечитываем явно (async-safe).
        await db.refresh(session)
        session.grading_status = GradingStatus.PENDING_MANUAL
        return False
