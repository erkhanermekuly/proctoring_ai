"""Управление идущей сессией (proctoring.control): сообщения студенту и завершение сессии.

Сообщения нейтральны и доставляются студенту по WebSocket (proctor.message); студент
подтверждает прочтение. Завершение — решение человека: ответы оцениваются, сессия
переходит в TERMINATED с указанием, кто и почему её завершил (аудит). В режиме
RECORDED_REVIEW живого наблюдения нет: оба действия отклоняются (409 LIVE_PROCTORING_DISABLED).
"""

from fastapi import APIRouter, BackgroundTasks, Depends, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session, owned_session
from app.broker import iso_z, publish_session_event, publish_to_both
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.lms_service import push_session_result
from app.models import (
    ACTIVE_SESSION_STATUSES,
    OPEN_SESSION_STATUSES,
    ProctorMessage,
    SessionStatus,
    User,
    uuid_str,
)
from app.proctoring_mode import ensure_live_proctoring
from app.schemas_exams import error_responses
from app.schemas_proctoring import (
    ProctorMessageCreateRequest,
    ProctorMessageResponse,
    SessionTerminateRequest,
    SessionTerminateResponse,
    StudentMessageResponse,
)
from app.session_finalize import grade_safely
from app.timeutils import utc_now

router = APIRouter(tags=["proctor control"])
MESSAGE_LIST_LIMIT = 200


def _student_message(message: ProctorMessage) -> StudentMessageResponse:
    return StudentMessageResponse(
        id=message.id,
        body=message.body,
        created_at=message.created_at,
        acknowledged_at=message.acknowledged_at,
    )


@router.post(
    "/sessions/{session_id}/messages",
    response_model=ProctorMessageResponse,
    status_code=201,
    responses=error_responses({409: ["SESSION_NOT_ACTIVE", "LIVE_PROCTORING_DISABLED"]}),
)
async def send_message(
    session_id: str,
    payload: ProctorMessageCreateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("proctoring.control")),
    db: AsyncSession = Depends(get_db),
) -> ProctorMessageResponse:
    organization_id, sender_id = principal.organization_id, principal.user.id
    sender_name = principal.user.full_name
    session = await authorize_session(db, principal, session_id)
    if session.status not in OPEN_SESSION_STATUSES:
        raise api_error(409, "SESSION_NOT_ACTIVE", "Session is finished", status=session.status)
    ensure_live_proctoring(session)
    message = ProctorMessage(
        id=uuid_str(),
        organization_id=organization_id,
        session_id=session_id,
        sender_id=sender_id,
        body=payload.body,
        created_at=utc_now(),
    )
    db.add(message)
    add_audit_log(
        db,
        request=request,
        action="proctor.message_sent",
        object_type="exam_session",
        object_id=session_id,
        organization_id=organization_id,
        actor_id=sender_id,
        new_values={"message_id": message.id, "length": len(payload.body)},
    )
    response = ProctorMessageResponse(
        id=message.id,
        session_id=session_id,
        body=message.body,
        created_at=message.created_at,
        acknowledged_at=None,
        sender_id=sender_id,
        sender_name=sender_name,
    )
    await db.commit()
    await publish_session_event(
        session_id,
        "proctor.message",
        {"id": response.id, "body": response.body, "created_at": iso_z(response.created_at)},
        audience="student",
    )
    await publish_session_event(
        session_id,
        "proctor.message",
        {"id": response.id, "created_at": iso_z(response.created_at), "sender_id": sender_id},
        audience="review",
    )
    return response


@router.get("/sessions/{session_id}/messages", response_model=list[ProctorMessageResponse])
async def list_messages(
    session_id: str,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> list[ProctorMessageResponse]:
    session = await authorize_session(db, principal, session_id)
    rows = (
        await db.execute(
            select(ProctorMessage, User.full_name)
            .join(User, User.id == ProctorMessage.sender_id)
            .where(ProctorMessage.session_id == session.id)
            .order_by(ProctorMessage.created_at)
            .limit(MESSAGE_LIST_LIMIT)
        )
    ).all()
    return [
        ProctorMessageResponse(
            id=message.id,
            session_id=message.session_id,
            body=message.body,
            created_at=message.created_at,
            acknowledged_at=message.acknowledged_at,
            sender_id=message.sender_id,
            sender_name=full_name,
        )
        for message, full_name in rows
    ]


@router.get("/me/sessions/{session_id}/messages", response_model=list[StudentMessageResponse])
async def my_messages(
    session_id: str,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> list[StudentMessageResponse]:
    session = await owned_session(db, session_id, principal)
    messages = await db.scalars(
        select(ProctorMessage)
        .where(ProctorMessage.session_id == session.id)
        .order_by(ProctorMessage.created_at)
        .limit(MESSAGE_LIST_LIMIT)
    )
    return [_student_message(message) for message in messages]


@router.post(
    "/me/sessions/{session_id}/messages/{message_id}/ack", response_model=StudentMessageResponse
)
async def acknowledge_message(
    session_id: str,
    message_id: str,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> StudentMessageResponse:
    session = await owned_session(db, session_id, principal)
    message = await db.scalar(
        select(ProctorMessage)
        .where(ProctorMessage.id == message_id, ProctorMessage.session_id == session.id)
        .with_for_update()
    )
    if message is None:
        raise api_error(404, "MESSAGE_NOT_FOUND", "Message not found")
    first_ack = message.acknowledged_at is None
    if first_ack:
        message.acknowledged_at = utc_now()
    result = _student_message(message)
    await db.commit()
    if first_ack:
        await publish_session_event(
            session_id,
            "proctor.message.acknowledged",
            {"id": message_id, "acknowledged_at": iso_z(result.acknowledged_at)},
            audience="review",
        )
    return result


@router.post(
    "/sessions/{session_id}/terminate",
    response_model=SessionTerminateResponse,
    responses=error_responses({409: ["SESSION_NOT_ACTIVE", "LIVE_PROCTORING_DISABLED"]}),
)
async def terminate_session(
    session_id: str,
    payload: SessionTerminateRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    principal: Principal = Depends(require_permission("proctoring.control")),
    db: AsyncSession = Depends(get_db),
) -> SessionTerminateResponse:
    organization_id, actor_id = principal.organization_id, principal.user.id
    session = await authorize_session(db, principal, session_id, lock=True)
    if session.status not in OPEN_SESSION_STATUSES:
        raise api_error(
            409, "SESSION_NOT_ACTIVE", "Session is already finished", status=session.status
        )
    ensure_live_proctoring(session)
    previous = session.status
    now = utc_now()
    started = session.status in ACTIVE_SESSION_STATUSES or session.started_at is not None
    session.submitted_at = now
    graded = await grade_safely(db, session) if started else True
    session.status = SessionStatus.TERMINATED
    session.terminated_by = actor_id
    session.termination_reason = payload.reason.strip()
    add_audit_log(
        db,
        request=request,
        action="session.terminated",
        object_type="exam_session",
        object_id=session_id,
        organization_id=organization_id,
        actor_id=actor_id,
        old_values={"status": previous},
        new_values={
            "status": SessionStatus.TERMINATED,
            "reason": session.termination_reason,
            "score_earned": float(session.score_earned)
            if session.score_earned is not None
            else None,
            "score_possible": (
                float(session.score_possible) if session.score_possible is not None else None
            ),
            "auto_graded": graded,
        },
    )
    result = SessionTerminateResponse(
        session_id=session_id,
        status=SessionStatus.TERMINATED,
        submitted_at=now,
        terminated_by=actor_id,
        termination_reason=session.termination_reason,
        grading_status=session.grading_status,
    )
    deadline = iso_z(session.server_deadline)
    await db.commit()
    await publish_to_both(session_id, "session.terminated", {"reason": result.termination_reason})
    await publish_to_both(
        session_id,
        "session.status",
        {"status": SessionStatus.TERMINATED, "server_deadline": deadline},
    )
    # Экзамен из LMS (MOOC): итог (завершена проктором) уходит туда сразу
    background_tasks.add_task(push_session_result, session_id)
    return result
