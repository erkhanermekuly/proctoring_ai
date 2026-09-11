"""Авто-вердикт сессии по образцу OpenProctorAI ExamAnalyzer и решение человека «Засчитать»/«Аннулировать» (ADR-022).

Вердикт — вспомогательная оценка (ТЗ §1: единичный AI-сигнал не является доказанным нарушением); lifecycle сессии
(ТЗ §35) не меняется — вместо статуса flagged OpenProctorAI используется поле verdict. Итоговое решение принимает
человек: verdict_override пересчётом никогда не перезаписывается. Оценивание здесь не выполняется — баллы считает
services/sessions._grade_session.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import Forbidden, InvalidTransition, ValidationFailed
from ..core.logging import get_logger
from ..core.rbac import Perm
from ..core.states import SessionStatus
from ..core.time import iso, utcnow
from ..models.exam import Course, Exam, ExamSession
from ..ws.publish import publish_event
from . import openproctor as op
from . import risk as risk_service

log = get_logger(__name__)

FINISHED = (SessionStatus.COMPLETED, SessionStatus.TERMINATED)


def verdict_fields(session: ExamSession) -> dict[str, Any]:
    """Поля вердикта для staff-представлений (SessionBrief, ResultRow, SessionCard, объяснение риска)."""
    return {
        "verdict": session.verdict, "verdict_override": session.verdict_override, "override_reason": session.override_reason, "override_by": session.override_by,
        "override_at": session.override_at, "ai_summary": session.ai_summary, "annulled": session.annulled,
    }


async def _publish(session: ExamSession, reason: str) -> None:
    # только канал экзамена (консоль проктора/преподавателя): студент AI-вердикт не видит
    await publish_event(
        "session.verdict", {"verdict": session.verdict, "verdict_override": session.verdict_override, "override_at": iso(session.override_at), "reason": reason},
        session_id=session.id, exam_id=session.exam_id, to_session=False,
    )


async def compute(db: AsyncSession, session: ExamSession, *, publish: bool = True) -> op.VerdictResult | None:
    """Пересчёт вердикта и ai_summary (только COMPLETED/TERMINATED). События — academic, без исключённых инцидентов."""
    if session.status not in FINISHED or session.started_at is None:
        return None  # сессия, прерванная до начала экзамена, вердикта не получает
    academic, _technical, _excluded = await risk_service.counted_events(db, session, None)
    pass_mark = (await db.execute(select(Exam.pass_score_percent).where(Exam.id == session.exam_id))).scalar_one_or_none()
    res = op.verdict_for(risk_service.scored(academic), score=session.score, max_score=session.max_score, pass_mark=pass_mark)
    session.verdict = res.verdict
    session.ai_summary = {**res.summary(), "computed_at": iso(utcnow())}
    db.add(session)
    await db.flush()
    if publish:
        await _publish(session, "recompute")
    return res


async def recompute(db: AsyncSession, session: ExamSession) -> op.VerdictResult | None:
    """Хук после submit/terminate/review/апелляции/ручной оценки: ошибка не ломает основную операцию, но логируется."""
    try:
        return await compute(db, session)
    except Exception:  # noqa: BLE001
        log.exception("verdict_recompute_failed", session_id=session.id)
        return None


async def _can_override(db: AsyncSession, user: CurrentUser, session: ExamSession) -> bool:
    """Администратор и комиссия (incidents:final) — любая сессия организации; преподаватель — владелец экзамена или его курса."""
    if user.is_admin() or user.has(Perm.INCIDENTS_FINAL):
        return True
    if not user.has(Perm.RESULTS_GRADE):
        return False
    exam = (await db.execute(select(Exam).where(Exam.id == session.exam_id))).scalar_one_or_none()
    if exam is None:
        return False
    if exam.owner_id == user.id:
        return True
    if exam.course_id:
        owner = (await db.execute(select(Course.owner_id).where(Course.id == exam.course_id))).scalar_one_or_none()
        return owner == user.id
    return False


async def override(db: AsyncSession, user: CurrentUser, session: ExamSession, *, action: str, reason: str) -> ExamSession:
    """«Засчитать» (passed) / «Аннулировать» (annulled) с обязательной причиной и аудитом (порт PATCH /sessions/{id}/override)."""
    action = (action or "").strip().lower()
    reason = (reason or "").strip()
    if action not in op.OVERRIDE_ACTIONS:
        raise ValidationFailed("action: допустимо passed|annulled")
    if len(reason) < 3:
        raise ValidationFailed("Укажите причину решения (не короче 3 символов)")
    if session.status not in FINISHED:
        raise InvalidTransition("Решение по результату принимается только после завершения сессии")
    if not await _can_override(db, user, session):
        raise Forbidden("Засчитать или аннулировать результат может преподаватель экзамена, комиссия или администратор")
    if session.verdict is None:
        await compute(db, session, publish=False)
    old = {"verdict": session.verdict, "verdict_override": session.verdict_override, "override_reason": session.override_reason, "override_by": session.override_by, "override_at": iso(session.override_at)}
    session.verdict_override = action
    session.override_reason = reason
    session.override_by = user.id
    session.override_at = utcnow()
    db.add(session)
    await db.flush()
    await write_audit(
        db, action="session.verdict_override", object_type="exam_session", object_id=session.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id,
        old_values=old, new_values={"verdict": session.verdict, "verdict_override": action, "override_reason": reason, "override_at": iso(session.override_at), "ai_summary": session.ai_summary}, ip=user.ip, user_agent=user.user_agent,
    )
    await _publish(session, "override")
    return session
