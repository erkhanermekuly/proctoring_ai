"""Результаты студента по всем попыткам (ТЗ §7: «по политике преподавателя»).

Балл отдаётся только если ``session_rules.results_visible_to_student`` разрешает его
показать (HIDDEN — никогда, AFTER_GRADING — после ручной проверки, IMMEDIATE — сразу,
предварительно при незавершённой ручной проверке). Фильтр выполняется на сервере.
"""

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.dependencies import Principal, require_permission
from app.models import (
    Exam,
    ExamSession,
    GradingStatus,
    ResultsVisibility,
    SessionStatus,
)
from app.schemas_results import MyResultResponse, VisibilityState
from app.session_rules import results_visibility, results_visible_to_student, student_scores

router = APIRouter(tags=["results"])
FINISHED = frozenset({SessionStatus.COMPLETED, SessionStatus.TERMINATED})


def visibility_state(session: ExamSession, visible: bool) -> VisibilityState:
    if session.status not in FINISHED:
        return "NOT_FINISHED"
    if results_visibility(session) == ResultsVisibility.HIDDEN:
        return "HIDDEN"
    if not visible:
        return "AWAITING_GRADING"
    if session.grading_status == GradingStatus.GRADED:
        return "FINAL"
    return "PRELIMINARY"


@router.get("/me/results", response_model=list[MyResultResponse])
async def my_results(
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> list[MyResultResponse]:
    rows = (
        await db.execute(
            select(ExamSession, Exam.title)
            .join(Exam, Exam.id == ExamSession.exam_id)
            .where(
                ExamSession.student_id == principal.user.id,
                ExamSession.organization_id == principal.organization_id,
            )
            .order_by(ExamSession.created_at.desc(), ExamSession.id)
            .limit(500)
        )
    ).all()
    results: list[MyResultResponse] = []
    for session, title in rows:
        visible = results_visible_to_student(session)
        # Единое правило видимости баллов для всех ответов студенту (F2b: session_rules).
        earned, possible = student_scores(session)
        results.append(
            MyResultResponse(
                session_id=session.id,
                exam_id=session.exam_id,
                exam_title=title,
                attempt_number=session.attempt_number,
                status=session.status,
                started_at=session.started_at,
                submitted_at=session.submitted_at,
                grading_status=session.grading_status if session.status in FINISHED else None,
                results_visibility=results_visibility(session),
                score_visible=visible,
                visibility_state=visibility_state(session, visible),
                score_earned=earned,
                score_possible=possible,
            )
        )
    return results
