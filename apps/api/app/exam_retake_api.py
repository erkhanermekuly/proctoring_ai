"""Повторный доступ к экзамену для студентов, которые уже его прошли.

Преподаватель с правом управления экзаменом выбирает назначения и с обоснованием открывает
каждому ещё одну попытку: новая сессия начинается с чистыми ответами, прежние попытки и их
оценки остаются в истории. Если окно экзамена закрыто, задаётся личный срок доступа
(``access_until``). Каждое решение пишется в аудит отдельной записью по назначению.

Отличие от ``POST /sessions/{id}/reopen``: там продолжается та же попытка (технический сбой).
"""

from datetime import datetime

from fastapi import APIRouter, Depends, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_exam
from app.broker import iso_z
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.exam_assignment_service import build_rows
from app.models import (
    OPEN_SESSION_STATUSES,
    ExamAssignment,
    ExamSession,
    ExamStatus,
    User,
)
from app.schemas_exams import RetakeRequest, RetakeResponse, RetakeSkipped, error_responses
from app.session_rules import FINISHED_SESSION_STATUSES, attempt_limit, window_end
from app.timeutils import as_utc, utc_now

router = APIRouter(tags=["exams"])


@router.post(
    "/exams/{exam_id}/assignments/retake",
    response_model=RetakeResponse,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["EXAM_NOT_FOUND"],
            409: ["EXAM_UNAVAILABLE"],
            422: ["ACCESS_UNTIL_REQUIRED", "ACCESS_UNTIL_INVALID"],
        }
    ),
)
async def grant_retake(
    exam_id: str,
    payload: RetakeRequest,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> RetakeResponse:
    exam = await authorize_exam(db, principal, exam_id, lock=True, manage=True)
    if exam.status != ExamStatus.PUBLISHED:
        raise api_error(409, "EXAM_UNAVAILABLE", "Only a published exam can be retaken")
    now = utc_now()
    access_until: datetime | None = (
        as_utc(payload.access_until) if payload.access_until is not None else None
    )
    if access_until is not None and access_until <= now:
        raise api_error(422, "ACCESS_UNTIL_INVALID", "access_until must be in the future")
    if access_until is not None and access_until <= as_utc(exam.starts_at):
        raise api_error(422, "ACCESS_UNTIL_INVALID", "access_until must be after the exam start")

    requested = list(dict.fromkeys(payload.assignment_ids))
    assignments = {
        assignment.id: assignment
        for assignment in await db.scalars(
            select(ExamAssignment)
            .where(ExamAssignment.id.in_(requested), ExamAssignment.exam_id == exam.id)
            .with_for_update()
        )
    }
    sessions: dict[str, list[ExamSession]] = {}
    if assignments:
        for session in await db.scalars(
            select(ExamSession)
            .where(ExamSession.assignment_id.in_(list(assignments)))
            .order_by(ExamSession.attempt_number)
        ):
            sessions.setdefault(session.assignment_id, []).append(session)

    skipped: list[RetakeSkipped] = []
    eligible: list[ExamAssignment] = []
    for assignment_id in requested:
        assignment = assignments.get(assignment_id)
        attempts = sessions.get(assignment_id, [])
        if assignment is None:
            skipped.append(RetakeSkipped(assignment_id=assignment_id, reason="NOT_FOUND"))
        elif any(item.status in OPEN_SESSION_STATUSES for item in attempts):
            skipped.append(RetakeSkipped(assignment_id=assignment_id, reason="SESSION_OPEN"))
        elif not any(item.status in FINISHED_SESSION_STATUSES for item in attempts):
            skipped.append(RetakeSkipped(assignment_id=assignment_id, reason="NOT_ATTEMPTED"))
        else:
            eligible.append(assignment)

    # Окно закрыто хотя бы для одного из выбранных — без личного срока попытку не начать.
    if access_until is None and any(window_end(exam, item) <= now for item in eligible):
        raise api_error(
            422,
            "ACCESS_UNTIL_REQUIRED",
            "The exam window is closed: set a personal access deadline",
            exam_ends_at=iso_z(as_utc(exam.ends_at)),
        )

    for assignment in eligible:
        used = len(sessions.get(assignment.id, []))
        old = {
            "extra_attempts": int(assignment.extra_attempts or 0),
            "attempts_allowed": attempt_limit(exam, assignment),
            "access_until": iso_z(assignment.access_until),
        }
        # Ровно одна новая попытка сверх уже использованных.
        assignment.extra_attempts = max(
            int(assignment.extra_attempts or 0), used + 1 - exam.max_attempts
        )
        if access_until is not None and access_until > window_end(exam, assignment):
            assignment.access_until = access_until
        add_audit_log(
            db,
            request=request,
            action="exam.retake_granted",
            object_type="exam_assignment",
            organization_id=principal.organization_id,
            actor_id=principal.user.id,
            object_id=assignment.id,
            old_values=old,
            new_values={
                "student_id": assignment.student_id,
                "attempts_used": used,
                "extra_attempts": assignment.extra_attempts,
                "attempts_allowed": attempt_limit(exam, assignment),
                "access_until": iso_z(assignment.access_until),
                "reason": payload.reason.strip(),
            },
        )
    await db.commit()

    granted = []
    if eligible:
        names = {
            user.id: user
            for user in await db.scalars(
                select(User).where(User.id.in_([item.student_id for item in eligible]))
            )
        }
        granted = await build_rows(
            db,
            [
                (
                    item,
                    names[item.student_id].full_name if item.student_id in names else "",
                    names[item.student_id].email if item.student_id in names else "",
                )
                for item in eligible
            ],
        )
    return RetakeResponse(granted=granted, skipped=skipped)
