"""Результаты студента по всем попыткам (ТЗ §7: «по политике преподавателя»).

Балл отдаётся только если ``session_rules.results_visible_to_student`` разрешает его
показать (HIDDEN — никогда, AFTER_GRADING — после ручной проверки, IMMEDIATE — сразу,
предварительно при незавершённой ручной проверке) и по попытке не осталось эпизодов
прокторинга без решения (``score_release``). Фильтр выполняется на сервере.
"""

from typing import Any

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import raiseload

from app.authz import owned_session
from app.db import get_db
from app.delivery_view import ALWAYS_SHUFFLED_TYPES, STUDENT_CONTENT_KEYS
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.grading_view import session_grading
from app.models import (
    Exam,
    ExamSession,
    GradingStatus,
    ResultsVisibility,
)
from app.schemas_exams import error_responses
from app.schemas_results import (
    GradingItem,
    MyResultResponse,
    StudentReviewItem,
    StudentReviewResponse,
    VisibilityState,
)
from app.score_release import answers_visibility, awaiting_review, is_awaiting_review
from app.session_rules import (
    FINISHED_SESSION_STATUSES,
    results_visibility,
    results_visible_to_student,
    shuffle_digest,
    student_scores,
)

router = APIRouter(tags=["results"])
# Цели сопоставления студент видел в вопросе вместе с номерами; без них его ответ не прочитать.
OWN_ANSWER_CONTENT_KEYS = STUDENT_CONTENT_KEYS | {"targets"}


def visibility_state(
    session: ExamSession, visible: bool, *, awaiting_review: bool
) -> VisibilityState:
    if session.status not in FINISHED_SESSION_STATUSES:
        return "NOT_FINISHED"
    if results_visibility(session) == ResultsVisibility.HIDDEN:
        return "HIDDEN"
    if awaiting_review:
        return "AWAITING_PROCTOR"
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
    waiting = await awaiting_review(db, [session for session, _ in rows])
    return [
        result_response(session, title, awaiting_review=session.id in waiting)
        for session, title in rows
    ]


def result_response(session: ExamSession, title: str, *, awaiting_review: bool) -> MyResultResponse:
    visible = results_visible_to_student(session, awaiting_review=awaiting_review)
    # Единое правило видимости баллов для всех ответов студенту (F2b: session_rules).
    earned, possible = student_scores(session, awaiting_review=awaiting_review)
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
        visibility_state=visibility_state(session, visible, awaiting_review=awaiting_review),
        score_earned=earned,
        score_possible=possible,
    )


def own_answer_only(session: ExamSession, item: GradingItem) -> StudentReviewItem:
    """Вопрос и ответ студента без ключа, пока экзамен идёт у других.

    Отметка «верно» на своём ответе — тот же правильный ответ (а «неверно» в вопросе
    «верно/неверно» — тем более), поэтому скрыты и отметки, и баллы по вопросам, и авторский
    порядок вариантов (в вопросах на порядок и сопоставление он и есть ответ)."""
    options = item.options
    if item.question_type in ALWAYS_SHUFFLED_TYPES:
        options = sorted(
            options,
            key=lambda option: shuffle_digest(
                session.id, item.question_id, "options", str(option.id)
            ),
        )
    content = item.content_json
    return review_item(
        item,
        content_json=(
            {key: value for key, value in content.items() if key in OWN_ANSWER_CONTENT_KEYS}
            if content
            else content
        ),
        options=[
            option.model_copy(update={"position": index}) for index, option in enumerate(options)
        ],
        correct_answer=None,
        is_correct=None,
        awarded_points=None,
    )


def review_item(item: GradingItem, **hidden: Any) -> StudentReviewItem:
    """Поля проверяющего (комментарий, кто оценил) студенту не передаются."""
    values = {name: getattr(item, name) for name in StudentReviewItem.model_fields}
    return StudentReviewItem(**{**values, **hidden})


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
    """Разбор своей попытки. Доступен по тем же правилам, что и балл
    (``results_visible_to_student``), иначе 409 ``RESULTS_NOT_AVAILABLE`` с
    ``visibility_state``.

    Правильные ответы, отметки «верно/неверно» и баллы по вопросам — после окончания экзамена
    для всех (``answers_visible``); до этого студент видит вопросы и свои ответы.
    """
    session = await owned_session(db, session_id, principal)
    waiting = await is_awaiting_review(db, session)
    if not results_visible_to_student(session, awaiting_review=waiting):
        raise api_error(
            409,
            "RESULTS_NOT_AVAILABLE",
            "Results are not available to the student yet",
            visibility_state=visibility_state(session, False, awaiting_review=waiting),
        )
    exam = await db.get(Exam, session.exam_id, options=[raiseload(Exam.questions)])
    if exam is None:  # pragma: no cover - внешний ключ гарантирует наличие экзамена
        raise api_error(404, "EXAM_NOT_FOUND", "Exam not found")
    grading = await session_grading(db, principal, session)
    answers_visible, visible_after = await answers_visibility(db, exam)
    return StudentReviewResponse(
        result=result_response(session, exam.title, awaiting_review=waiting),
        items=[
            review_item(item) if answers_visible else own_answer_only(session, item)
            for item in grading.items
        ],
        answers_visible=answers_visible,
        answers_visible_after=visible_after,
    )
