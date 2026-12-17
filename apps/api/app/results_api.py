"""Результаты студента по всем попыткам (ТЗ §7: «по политике преподавателя»).

Балл отдаётся только если ``session_rules.results_visible_to_student`` разрешает его
показать (HIDDEN — никогда, AFTER_GRADING — после ручной проверки, IMMEDIATE — сразу,
предварительно при незавершённой ручной проверке). Фильтр выполняется на сервере.
"""

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import raiseload

from app.authz import owned_session
from app.db import get_db
from app.delivery_view import STUDENT_CONTENT_KEYS
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.grading_view import session_grading
from app.models import (
    OPEN_SESSION_STATUSES,
    Exam,
    ExamAssignment,
    ExamSession,
    GradingStatus,
    ResultsVisibility,
)
from app.schemas_exams import error_responses
from app.schemas_results import (
    MyResultResponse,
    StudentReviewItem,
    StudentReviewResponse,
    VisibilityState,
)
from app.session_rules import (
    FINISHED_SESSION_STATUSES,
    attempt_limit,
    results_visibility,
    results_visible_to_student,
    student_scores,
    window_end,
)
from app.timeutils import utc_now

router = APIRouter(tags=["results"])


async def may_attempt_again(db: AsyncSession, session: ExamSession, exam: Exam | None) -> bool:
    """У студента есть открытая попытка или ещё можно начать новую (лимит и окно)."""
    if exam is None:
        return False
    assignment = (
        await db.get(ExamAssignment, session.assignment_id) if session.assignment_id else None
    )
    statuses = list(
        await db.scalars(
            select(ExamSession.status).where(ExamSession.assignment_id == session.assignment_id)
        )
    )
    if any(item in OPEN_SESSION_STATUSES for item in statuses):
        return True
    return len(statuses) < attempt_limit(exam, assignment) and window_end(exam, assignment) > (
        utc_now()
    )


def visibility_state(session: ExamSession, visible: bool) -> VisibilityState:
    if session.status not in FINISHED_SESSION_STATUSES:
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
    return [result_response(session, title) for session, title in rows]


def result_response(session: ExamSession, title: str) -> MyResultResponse:
    visible = results_visible_to_student(session)
    # Единое правило видимости баллов для всех ответов студенту (F2b: session_rules).
    earned, possible = student_scores(session)
    return MyResultResponse(
        session_id=session.id,
        exam_id=session.exam_id,
        exam_title=title,
        attempt_number=session.attempt_number,
        status=session.status,
        started_at=session.started_at,
        submitted_at=session.submitted_at,
        grading_status=(
            session.grading_status if session.status in FINISHED_SESSION_STATUSES else None
        ),
        results_visibility=results_visibility(session),
        score_visible=visible,
        visibility_state=visibility_state(session, visible),
        score_earned=earned,
        score_possible=possible,
    )


@router.get(
    "/me/sessions/{session_id}/review",
    response_model=StudentReviewResponse,
    responses=error_responses({404: ["SESSION_NOT_FOUND"], 409: ["RESULTS_NOT_AVAILABLE"]}),
)
async def my_session_review(
    session_id: str,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> StudentReviewResponse:
    """Разбор своей попытки: какие ответы верны, какие нет, баллы и правильные ответы.

    Доступен по тем же правилам, что и балл (``results_visible_to_student``): HIDDEN — никогда,
    AFTER_GRADING — после ручной проверки, IMMEDIATE — сразу после сдачи (ответы без ручной
    оценки помечены «ждёт проверки»). Иначе 409 ``RESULTS_NOT_AVAILABLE`` с ``visibility_state``.
    """
    session = await owned_session(db, session_id, principal)
    if not results_visible_to_student(session):
        raise api_error(
            409,
            "RESULTS_NOT_AVAILABLE",
            "Results are not available to the student yet",
            visibility_state=visibility_state(session, False),
        )
    exam = await db.get(Exam, session.exam_id, options=[raiseload(Exam.questions)])
    grading = await session_grading(db, principal, session)
    # Ключ ответов — только когда попыток больше не будет: иначе студент сдал бы пустую попытку,
    # прочитал правильные ответы и набрал полный балл в следующей (или передал их другим).
    withhold_key = await may_attempt_again(db, session, exam)
    items = [
        StudentReviewItem(
            question_id=item.question_id,
            number=item.number,
            question_type=item.question_type,
            prompt=item.prompt,
            content_json=(
                {k: v for k, v in item.content_json.items() if k in STUDENT_CONTENT_KEYS}
                if withhold_key and item.content_json
                else item.content_json
            ),
            options=item.options,
            correct_answer=None if withhold_key else item.correct_answer,
            max_points=item.max_points,
            manual=item.manual,
            answered=item.answered,
            value=item.value,
            is_correct=item.is_correct,
            awarded_points=item.awarded_points,
            requires_manual_grading=item.requires_manual_grading,
            file=item.file,
            attachments=item.attachments,
        )
        for item in grading.items
    ]
    return StudentReviewResponse(
        result=result_response(session, exam.title if exam else ""), items=items
    )
