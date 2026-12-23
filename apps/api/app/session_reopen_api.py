"""Административное возобновление завершённой попытки (ТЗ §11).

После окончательной отправки студент изменить ответы не может. Если попытка закрыта из-за
технического сбоя (автосдача по дедлайну при падении компьютера, завершение по офлайн-политике),
преподаватель с правом управления экзаменом возобновляет её с обоснованием и новым сроком.
Прежние значения (статус, время сдачи, баллы, причина завершения) и решение пишутся в аудит;
при повторной сдаче попытка оценивается заново, ручные оценки выставляются повторно.
"""

from datetime import timedelta

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session
from app.broker import iso_z, publish_to_both
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.models import OPEN_SESSION_STATUSES, ExamSession, SessionStatus
from app.schemas import LifecycleResponse
from app.timeutils import utc_now

router = APIRouter(tags=["sessions"])
REOPENABLE_STATUSES = frozenset({SessionStatus.COMPLETED, SessionStatus.TERMINATED})


class SessionReopenRequest(BaseModel):
    reason: str = Field(min_length=10, max_length=1000)
    minutes: int = Field(ge=1, le=600)


def _number(value: object) -> float | None:
    return None if value is None else float(value)  # type: ignore[arg-type]


@router.post("/sessions/{session_id}/reopen", response_model=LifecycleResponse)
async def reopen_session(
    session_id: str,
    payload: SessionReopenRequest,
    request: Request,
    principal: Principal = Depends(require_permission("exams.manage")),
    db: AsyncSession = Depends(get_db),
) -> LifecycleResponse:
    session = await authorize_session(db, principal, session_id, lock=True, manage=True)
    if session.status not in REOPENABLE_STATUSES:
        raise api_error(
            409,
            "SESSION_NOT_REOPENABLE",
            "Only a completed or terminated attempt can be reopened",
            session_status=str(session.status),
        )
    if session.started_at is None:
        # Попытка закрыта до начала (окно экзамена прошло): возобновление обошло бы согласие,
        # проверку системы и личности. Такому студенту выдают повторный доступ.
        raise api_error(
            409,
            "SESSION_NEVER_STARTED",
            "The student never started this attempt; grant repeated access instead",
        )
    # Завершение человеком (проктор, комиссия — за нарушение) — решение надзора: отменить его
    # может сам завершивший или тот, кто решает апелляции, но не преподаватель экзамена.
    if (
        session.terminated_by is not None
        and session.terminated_by != principal.user.id
        and "appeals.resolve" not in principal.permissions
    ):
        raise api_error(
            403,
            "REOPEN_FORBIDDEN",
            "An attempt terminated by a proctor can be reopened only through the commission",
        )
    other = await db.scalar(
        select(ExamSession.id).where(
            ExamSession.assignment_id == session.assignment_id,
            ExamSession.id != session.id,
            (ExamSession.attempt_number > session.attempt_number)
            | ExamSession.status.in_([str(item) for item in OPEN_SESSION_STATUSES]),
        )
    )
    if other is not None:
        # Возобновляется только последняя попытка и только когда другой открытой нет.
        raise api_error(
            409, "SESSION_NOT_REOPENABLE", "A newer attempt exists", reason="NEWER_ATTEMPT"
        )
    now = utc_now()
    old_values = {
        "status": str(session.status),
        "submitted_at": iso_z(session.submitted_at),
        "server_deadline": iso_z(session.server_deadline),
        "score_earned": _number(session.score_earned),
        "score_possible": _number(session.score_possible),
        "grading_status": session.grading_status,
        "terminated_by": session.terminated_by,
        "termination_reason": session.termination_reason,
    }
    session.status = SessionStatus.IN_PROGRESS
    session.server_deadline = now + timedelta(minutes=payload.minutes)
    session.submitted_at = None
    session.last_heartbeat_at = now
    session.score_earned = None
    session.score_possible = None
    session.grading_status = None
    session.terminated_by = None
    session.termination_reason = None
    add_audit_log(
        db,
        request=request,
        action="session.reopened",
        object_type="exam_session",
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        object_id=session.id,
        old_values=old_values,
        new_values={
            "status": SessionStatus.IN_PROGRESS,
            "server_deadline": iso_z(session.server_deadline),
            "minutes": payload.minutes,
            "reason": payload.reason,
        },
    )
    await db.commit()
    deadline = session.server_deadline
    await publish_to_both(
        session_id,
        "session.status",
        {"status": SessionStatus.IN_PROGRESS, "server_deadline": iso_z(deadline)},
    )
    return LifecycleResponse(
        status=SessionStatus.IN_PROGRESS, server_time=now, server_deadline=deadline
    )
