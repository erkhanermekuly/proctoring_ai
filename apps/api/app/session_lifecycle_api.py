"""Шаги попытки до экзамена и старт: согласие, проверка системы, старт с учётом
дополнительного времени. Роутер подключается в ``app.session_api.router``."""

from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, Request, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import raiseload

from app.audit import add_audit_log
from app.authz import owned_session
from app.broker import publish_session_event
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.identity_sources import ADMISSION_EXPIRED, ADMISSION_SOURCES
from app.models import (
    ACTIVE_SESSION_STATUSES,
    Exam,
    ExamSession,
    ExamStatus,
    HybridIdentityAttempt,
    LocalIdentityConfirmation,
    SessionConsent,
    SessionStatus,
    SystemCheck,
)
from app.processing_policy import HYBRID_IDENTITY, POLICY_VERSIONS, attempt_profile
from app.schemas import ConsentRequest, LifecycleResponse, SystemCheckRequest
from app.session_rules import (
    frozen_policy,
    lifecycle,
    session_deadline,
    snapshot_extra_minutes,
    snapshot_window_end,
)
from app.timeutils import utc_now

router = APIRouter(tags=["sessions"])


async def ensure_hybrid_admission(
    db: AsyncSession, session: ExamSession, principal: Principal, request: Request
) -> None:
    """HYBRID_IDENTITY (ADR-013): START by the server's admission record, never by a UI flag.

    The record is written only by the identity decision of this attempt (in the transaction
    that moves it to READY); the frozen policy version must be the one the decision was made for,
    and the decision must be recent. An expired admission sends the attempt back to the identity
    step: nobody has started, so the exam content has not been shown yet.
    """
    admission = await db.scalar(
        select(LocalIdentityConfirmation)
        .where(
            LocalIdentityConfirmation.session_id == session.id,
            LocalIdentityConfirmation.organization_id == session.organization_id,
            LocalIdentityConfirmation.user_id == session.student_id,
            LocalIdentityConfirmation.method.in_(ADMISSION_SOURCES),
        )
        .order_by(LocalIdentityConfirmation.created_at.desc())
        .limit(1)
    )
    if admission is None or session.policy_version != POLICY_VERSIONS[HYBRID_IDENTITY]:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "IDENTITY_CHECK_REQUIRED",
            "Identity check is required before start",
        )
    lifetime = timedelta(minutes=get_settings().hybrid_admission_minutes)
    if admission.created_at + lifetime > utc_now():
        return
    add_audit_log(
        db,
        request=request,
        action="identity.admission_expired",
        object_type="exam_session",
        object_id=session.id,
        organization_id=session.organization_id,
        actor_id=principal.user.id,
        old_values={"method": admission.method, "confirmed_at": iso(admission.created_at)},
    )
    admission.method = ADMISSION_EXPIRED
    # The attempt holds one admission at a time: the place is free for the next decision.
    await db.execute(
        update(HybridIdentityAttempt)
        .where(HybridIdentityAttempt.admitted_session_id == session.id)
        .values(admitted_session_id=None)
    )
    session.status = SessionStatus.IDENTITY_CHECK
    await db.commit()
    await publish_status(session, "student", "review")
    raise api_error(
        status.HTTP_409_CONFLICT,
        "IDENTITY_CHECK_REQUIRED",
        "The admission has expired, confirm identity again",
        reason=ADMISSION_EXPIRED,
    )


def iso(value: datetime | None) -> str | None:
    return value.isoformat().replace("+00:00", "Z") if value else None


async def publish_status(session: ExamSession, *audiences: str) -> None:
    """``session.status`` для студента и/или проверяющих (монитор видит смену сразу)."""
    payload = {"status": str(session.status), "server_deadline": iso(session.server_deadline)}
    for audience in audiences:
        await publish_session_event(session.id, "session.status", payload, audience=audience)


@router.post("/sessions/{session_id}/consent", status_code=status.HTTP_204_NO_CONTENT)
async def consent(
    session_id: str,
    payload: ConsentRequest,
    request: Request,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> None:
    session = await owned_session(db, session_id, principal, lock=True)
    expected = (session.policy_snapshot or {}).get("consent_version")
    if not payload.accepted or payload.policy_version != expected:
        raise api_error(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "CONSENT_REQUIRED",
            "Current data policy must be accepted",
            policy_version=expected,
        )
    if await db.scalar(select(SessionConsent.id).where(SessionConsent.session_id == session.id)):
        return
    db.add(
        SessionConsent(
            session_id=session.id, user_id=principal.user.id, policy_version=payload.policy_version
        )
    )
    add_audit_log(
        db,
        request=request,
        action="session.consent_accepted",
        object_type="exam_session",
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        object_id=session.id,
        new_values={"policy_version": payload.policy_version},
    )
    await db.commit()


@router.post("/sessions/{session_id}/system-check", response_model=LifecycleResponse)
async def system_check(
    session_id: str,
    payload: SystemCheckRequest,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> LifecycleResponse:
    session = await owned_session(db, session_id, principal, lock=True)
    if session.status not in {SessionStatus.CREATED, SessionStatus.SYSTEM_CHECK}:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "SYSTEM_CHECK_NOT_ALLOWED",
            "System check is not allowed",
            session_status=str(session.status),
        )
    consented = await db.scalar(
        select(SessionConsent.id).where(SessionConsent.session_id == session.id)
    )
    if not consented:
        raise api_error(status.HTTP_409_CONFLICT, "CONSENT_REQUIRED", "Consent is required")
    policy = session.policy_snapshot or {}
    passed = (
        payload.browser_supported
        and payload.network_ok
        and payload.performance_ok
        and (payload.camera or not policy.get("requires_camera"))
        and (payload.microphone or not policy.get("requires_microphone"))
        and (payload.screen_share or not policy.get("requires_screen_share"))
    )
    session.status = SessionStatus.SYSTEM_CHECK
    db.add(SystemCheck(session_id=session.id, passed=passed, results_json=payload.model_dump()))
    if passed:
        session.status = (
            SessionStatus.IDENTITY_CHECK
            if policy.get("requires_identity_check")
            else SessionStatus.READY
        )
    await db.commit()
    return lifecycle(session)


@router.post("/sessions/{session_id}/start", response_model=LifecycleResponse)
async def start(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> LifecycleResponse:
    session = await owned_session(db, session_id, principal, lock=True)
    if session.status in ACTIVE_SESSION_STATUSES:
        # Повтор старта после потерянного ответа: состояние уже идущей попытки.
        return lifecycle(session)
    if session.status == SessionStatus.IDENTITY_CHECK:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "IDENTITY_CHECK_REQUIRED",
            "Identity check is required before start",
        )
    if session.status != SessionStatus.READY:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "SESSION_NOT_READY",
            "Session is not ready",
            session_status=str(session.status),
        )
    exam = await db.get(Exam, session.exam_id, options=[raiseload(Exam.questions)])
    now = utc_now()
    if exam is None or exam.status != ExamStatus.PUBLISHED:
        raise api_error(status.HTTP_409_CONFLICT, "EXAM_UNAVAILABLE", "Exam is unavailable")
    if now < exam.starts_at:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "EXAM_NOT_STARTED",
            "Exam has not started yet",
            starts_at=iso(exam.starts_at),
            server_time=iso(now),
        )
    ends_at = snapshot_window_end(session, exam.ends_at)
    if now >= ends_at:
        raise api_error(status.HTTP_409_CONFLICT, "EXAM_WINDOW_CLOSED", "Exam window is closed")
    if attempt_profile(session) == HYBRID_IDENTITY:
        # Last: a closed exam must not send the student back to the camera.
        await ensure_hybrid_admission(db, session, principal, request)
    extra = snapshot_extra_minutes(session)
    session.started_at = now
    session.last_heartbeat_at = now
    session.server_deadline = session_deadline(exam, now, extra, ends_at)
    session.status = SessionStatus.IN_PROGRESS
    add_audit_log(
        db,
        request=request,
        action="session.started",
        object_type="exam_session",
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        object_id=session.id,
        new_values={"server_deadline": iso(session.server_deadline), "extra_time_minutes": extra},
    )
    await db.commit()
    # Клиенту отдаётся ровно то, что хранится в БД (а не значение из памяти).
    await db.refresh(session)
    await publish_status(session, "review")
    # exam.time_sync (ТЗ §18): уже открытые вкладки студента получают дедлайн начатой попытки.
    await publish_session_event(
        session.id,
        "exam.time_sync",
        {
            "server_time": iso(utc_now()),
            "server_deadline": iso(session.server_deadline),
            "status": str(session.status),
        },
        audience="student",
    )
    return LifecycleResponse(
        status=session.status,
        server_time=now,
        server_deadline=session.server_deadline,
        **frozen_policy(session),
    )
