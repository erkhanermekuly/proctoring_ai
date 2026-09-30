"""Проверка работ: очередь, ответы попытки для проверяющего, ручная оценка (ТЗ §8, §11).

Доступ — ``exams.grade`` и право управления экзаменом (владелец, TEACHER-сотрудник,
надзор). Проверяющий видит правильные ответы и файлы ответов (короткоживущие ссылки).
Открытые вопросы оцениваются вручную; автоматическую оценку закрытого вопроса можно
исправить вручную — с обязательным аудитом старого и нового балла.
"""

from decimal import Decimal

from fastapi import APIRouter, Depends, Query, Request
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_exam, authorize_session, manageable_exam_filter
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.grading import question_points, requires_manual_grading, session_question_rows
from app.grading_view import session_grading
from app.models import (
    Exam,
    ExamSession,
    GradingStatus,
    SessionStatus,
    StudentAnswer,
    User,
)
from app.results_api import router as results_router
from app.schemas import ManualGradeRequest, ManualGradeResponse
from app.schemas_exams import error_responses
from app.schemas_results import GradingQueueItem, SessionGradingResponse
from app.timeutils import utc_now

router = APIRouter(tags=["grading"])
FINISHED_STATUSES = (SessionStatus.COMPLETED, SessionStatus.TERMINATED)


def as_float(value: object) -> float | None:
    return None if value is None else float(Decimal(str(value)))


@router.get(
    "/grading/queue",
    response_model=list[GradingQueueItem],
    responses=error_responses({403: ["EXAM_MANAGE_FORBIDDEN"], 404: ["EXAM_NOT_FOUND"]}),
)
async def grading_queue(
    exam_id: str | None = None,
    include_graded: bool = False,
    limit: int = Query(default=200, ge=1, le=1000),
    principal: Principal = Depends(require_permission("exams.grade")),
    db: AsyncSession = Depends(get_db),
) -> list[GradingQueueItem]:
    """Завершённые попытки управляемых экзаменов, ожидающие ручной проверки (старые —
    первыми); ``include_graded=true`` добавляет уже проверенные для пересмотра."""
    if exam_id is not None:
        await authorize_exam(db, principal, exam_id, manage=True)
    statement = (
        select(ExamSession, Exam.title, User.full_name)
        .join(Exam, Exam.id == ExamSession.exam_id)
        .join(User, User.id == ExamSession.student_id)
        .where(
            ExamSession.organization_id == principal.organization_id,
            ExamSession.status.in_(FINISHED_STATUSES),
            manageable_exam_filter(principal),
        )
    )
    if exam_id is not None:
        statement = statement.where(ExamSession.exam_id == exam_id)
    if not include_graded:
        statement = statement.where(ExamSession.grading_status == GradingStatus.PENDING_MANUAL)
    rows = (
        await db.execute(statement.order_by(ExamSession.submitted_at, ExamSession.id).limit(limit))
    ).all()
    session_ids = [session.id for session, _, _ in rows]
    pending = dict(
        (
            await db.execute(
                select(StudentAnswer.session_id, func.count())
                .where(
                    StudentAnswer.session_id.in_(session_ids),
                    StudentAnswer.requires_manual_grading.is_(True),
                )
                .group_by(StudentAnswer.session_id)
            )
        ).all()
        if session_ids
        else []
    )
    return [
        GradingQueueItem(
            session_id=session.id,
            exam_id=session.exam_id,
            exam_title=title,
            student_id=session.student_id,
            student_name=full_name,
            attempt_number=session.attempt_number,
            status=session.status,
            submitted_at=session.submitted_at,
            grading_status=session.grading_status,
            pending_count=int(pending.get(session.id, 0)),
            score_earned=as_float(session.score_earned),
            score_possible=as_float(session.score_possible),
        )
        for session, title, full_name in rows
    ]


@router.get(
    "/sessions/{session_id}/grading",
    response_model=SessionGradingResponse,
    responses=error_responses(
        {403: ["EXAM_MANAGE_FORBIDDEN"], 404: ["SESSION_NOT_FOUND"], 409: ["SESSION_NOT_FINISHED"]}
    ),
)
async def get_session_grading(
    session_id: str,
    principal: Principal = Depends(require_permission("exams.grade")),
    db: AsyncSession = Depends(get_db),
) -> SessionGradingResponse:
    session = await authorize_session(db, principal, session_id, manage=True)
    if session.status not in FINISHED_STATUSES:
        raise api_error(409, "SESSION_NOT_FINISHED", "The attempt is not finished yet")
    return await session_grading(db, principal, session)


@router.patch(
    "/sessions/{session_id}/answers/{question_id}/grade",
    response_model=ManualGradeResponse,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["SESSION_NOT_FOUND", "QUESTION_NOT_IN_ATTEMPT", "ANSWER_NOT_FOUND"],
            409: ["SESSION_NOT_FINISHED"],
            422: ["POINTS_EXCEED_MAX"],
        }
    ),
)
async def grade_answer(
    session_id: str,
    question_id: str,
    payload: ManualGradeRequest,
    request: Request,
    principal: Principal = Depends(require_permission("exams.grade")),
    db: AsyncSession = Depends(get_db),
) -> ManualGradeResponse:
    organization_id, actor_id = principal.organization_id, principal.user.id
    session = await authorize_session(db, principal, session_id, lock=True, manage=True)
    if session.status not in FINISHED_STATUSES:
        raise api_error(409, "SESSION_NOT_FINISHED", "The attempt is not finished yet")
    rows = {
        question.id: (question, link) for question, link in await session_question_rows(db, session)
    }
    if question_id not in rows:
        raise api_error(404, "QUESTION_NOT_IN_ATTEMPT", "Question is not part of this attempt")
    question, exam_question = rows[question_id]
    answer = await db.scalar(
        select(StudentAnswer)
        .where(StudentAnswer.session_id == session.id, StudentAnswer.question_id == question_id)
        .with_for_update()
    )
    if answer is None:
        raise api_error(404, "ANSWER_NOT_FOUND", "The student did not answer this question")
    max_points = question_points(exam_question, question)
    awarded = Decimal(str(payload.awarded_points))
    if awarded > max_points:
        raise api_error(
            422,
            "POINTS_EXCEED_MAX",
            "Awarded points exceed question points",
            max_points=float(max_points),
        )
    override = not requires_manual_grading(question)
    old = {
        "question_id": question_id,
        "awarded_points": as_float(answer.awarded_points),
        "is_correct": answer.is_correct,
        "comment": answer.grader_comment,
        "graded_by": answer.graded_by,
    }
    answer.awarded_points = awarded
    answer.is_correct = awarded == max_points
    answer.requires_manual_grading = False
    answer.graded_at = utc_now()
    answer.graded_by = actor_id
    if "comment" in payload.model_fields_set:
        answer.grader_comment = (payload.comment or "").strip() or None
    await db.flush()
    remaining = await db.scalar(
        select(func.count())
        .select_from(StudentAnswer)
        .where(
            StudentAnswer.session_id == session.id,
            StudentAnswer.question_id.in_(list(rows)),
            StudentAnswer.requires_manual_grading.is_(True),
        )
    )
    earned = await db.scalar(
        select(func.coalesce(func.sum(StudentAnswer.awarded_points), 0)).where(
            StudentAnswer.session_id == session.id,
            StudentAnswer.question_id.in_(list(rows)),
        )
    )
    old_score = as_float(session.score_earned)
    session.score_earned = Decimal(str(earned or 0))
    session.grading_status = GradingStatus.PENDING_MANUAL if remaining else GradingStatus.GRADED
    add_audit_log(
        db,
        request=request,
        action="answer.grade_overridden" if override else "answer.manually_graded",
        object_type="student_answer",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=session_id,
        old_values={**old, "session_score": old_score},
        new_values={
            "question_id": question_id,
            "awarded_points": float(awarded),
            "is_correct": answer.is_correct,
            "comment": answer.grader_comment,
            "session_score": as_float(session.score_earned),
            "grading_status": session.grading_status,
        },
    )
    await db.commit()
    return ManualGradeResponse(
        session_id=session_id,
        question_id=question_id,
        awarded_points=float(awarded),
        grading_status=session.grading_status,
        comment=answer.grader_comment,
        is_correct=answer.is_correct,
        score_earned=as_float(session.score_earned),
        score_possible=as_float(session.score_possible),
    )


router.include_router(results_router)
