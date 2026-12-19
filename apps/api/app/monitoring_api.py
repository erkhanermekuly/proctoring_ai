"""Мониторинг экзамена: участники (риск, устройства, личность, инциденты) и лента событий.

Все выборки ограничены сессиями одного экзамена (без сканирования инцидентов всей
организации): счётчики инцидентов и статусы проверки личности — по одному запросу. Строка
участника содержит режим прокторинга из снимка политики сессии (ТЗ §5): в RECORDED_REVIEW
интерфейс скрывает живые действия до завершения попытки.
"""

from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, Query, Response
from pydantic import BaseModel, Field
from sqlalchemy import String, and_, case, cast, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.accounts import groups_by_user
from app.authz import authorize_exam, authorize_session
from app.broker import publish_session_event
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.event_catalog import EVENT_TYPES
from app.models import (
    OPEN_INCIDENT_STATUSES,
    ExamQuestion,
    ExamSession,
    IdentityCheck,
    IncidentEvent,
    IncidentKind,
    IncidentStatus,
    ProctoringEvent,
    ProctoringIncident,
    SessionRisk,
    SessionStatus,
    StudentAnswer,
    User,
)
from app.processing_policy import attempt_profile
from app.proctoring_mode import session_mode
from app.schemas import SessionMonitorRow
from app.schemas_proctoring import SessionEventResponse

router = APIRouter(tags=["monitoring"])
IDENTITY_VISIBLE_STATUSES = ("CAPTURED", "VERIFIED", "REJECTED")
STATUS_ORDER = {
    SessionStatus.TEMP_OFFLINE: 0,
    SessionStatus.IN_PROGRESS: 1,
    SessionStatus.SUBMITTING: 2,
    SessionStatus.READY: 3,
    SessionStatus.IDENTITY_CHECK: 4,
    SessionStatus.SYSTEM_CHECK: 5,
    SessionStatus.CREATED: 6,
    SessionStatus.TERMINATED: 7,
    SessionStatus.COMPLETED: 8,
}
FINAL_INCIDENT_STATUSES = (IncidentStatus.REJECTED, IncidentStatus.RESOLVED)


class WatchRequest(BaseModel):
    """Присутствие проверяющего на экране попытки: heartbeat, пока экран открыт."""

    viewer_id: str = Field(min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    active: bool = True


@router.post("/sessions/{session_id}/watch", status_code=204)
async def watch_session(
    session_id: str,
    payload: WatchRequest,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Студент видит, что проверяющий открыл его попытку (наблюдение не скрывается, ТЗ §22).

    Экран разбора шлёт heartbeat каждые 15 с, пока открыт, и ``active: false`` при закрытии;
    у студента уведомление гаснет через 45 с без heartbeat. Данные попытки не передаются —
    только ``viewer_id`` вкладки и имя проверяющего (``proctor.watching`` в канал студента).
    """
    await authorize_session(db, principal, session_id)
    await publish_session_event(
        session_id,
        "proctor.watching",
        {
            "viewer_id": payload.viewer_id,
            "viewer_name": principal.user.full_name,
            "active": payload.active,
        },
        audience="student",
    )
    return Response(status_code=204)


async def latest_identity_status(db: AsyncSession, session_ids: list[str]) -> dict[str, str]:
    """Статус проверки личности попыток страницы (не всего экзамена: монитор опрашивается)."""
    if not session_ids:
        return {}
    rows = (
        await db.execute(
            select(IdentityCheck.session_id, IdentityCheck.status)
            .where(
                IdentityCheck.session_id.in_(session_ids),
                IdentityCheck.status.in_(IDENTITY_VISIBLE_STATUSES),
            )
            .order_by(IdentityCheck.created_at)
        )
    ).all()
    # Последний снимок сессии определяет статус (после REJECTED возможна пересъёмка).
    return {session_id: status for session_id, status in rows}


async def answered_counts(db: AsyncSession, session_ids: list[str]) -> dict[str, int]:
    """Вопросов с непустым ответом (очищенный ответ хранится как JSON null)."""
    if not session_ids:
        return {}
    rows = await db.execute(
        select(StudentAnswer.session_id, func.count())
        .where(
            StudentAnswer.session_id.in_(session_ids),
            StudentAnswer.value_json.is_not(None),
            func.coalesce(cast(StudentAnswer.value_json, String), "null") != "null",
        )
        .group_by(StudentAnswer.session_id)
    )
    return {session_id: int(count) for session_id, count in rows}


async def last_events(db: AsyncSession, session_ids: list[str]) -> dict[str, tuple[str, datetime]]:
    """Последнее событие прокторинга каждой попытки (одним запросом по странице)."""
    if not session_ids:
        return {}
    latest = (
        select(
            ProctoringEvent.session_id.label("session_id"),
            func.max(ProctoringEvent.started_at).label("started_at"),
        )
        .where(ProctoringEvent.session_id.in_(session_ids))
        .group_by(ProctoringEvent.session_id)
        .subquery()
    )
    rows = await db.execute(
        select(ProctoringEvent.session_id, ProctoringEvent.event_type, ProctoringEvent.started_at)
        .join(
            latest,
            and_(
                latest.c.session_id == ProctoringEvent.session_id,
                latest.c.started_at == ProctoringEvent.started_at,
            ),
        )
        .order_by(ProctoringEvent.sequence_number.desc())
    )
    result: dict[str, tuple[str, datetime]] = {}
    for session_id, event_type, started_at in rows:
        result.setdefault(session_id, (event_type, started_at))
    return result


@router.get("/exams/{exam_id}/sessions", response_model=list[SessionMonitorRow])
async def list_exam_sessions(
    exam_id: str,
    response: Response,
    sort: Literal["created", "risk", "name", "status"] = Query(default="created"),
    limit: int = Query(default=1000, ge=1, le=5000),
    offset: int = Query(default=0, ge=0),
    principal: Principal = Depends(
        require_permission("proctoring.review", "exams.grade", "reports.read")
    ),
    db: AsyncSession = Depends(get_db),
) -> list[SessionMonitorRow]:
    exam = await authorize_exam(db, principal, exam_id)
    open_statuses = [str(item) for item in OPEN_INCIDENT_STATUSES]
    technical = ProctoringIncident.kind == IncidentKind.TECHNICAL
    counts = (
        select(
            ProctoringIncident.session_id.label("session_id"),
            func.sum(
                case((and_(ProctoringIncident.status.in_(open_statuses), ~technical), 1), else_=0)
            ).label("open_incidents"),
            func.sum(case((technical, 1), else_=0)).label("technical_incidents"),
            func.sum(
                case(
                    (
                        and_(
                            ProctoringIncident.escalated_to.is_not(None),
                            ProctoringIncident.status.not_in(
                                [str(item) for item in FINAL_INCIDENT_STATUSES]
                            ),
                        ),
                        1,
                    ),
                    else_=0,
                )
            ).label("escalated_incidents"),
        )
        .join(ExamSession, ExamSession.id == ProctoringIncident.session_id)
        .where(ExamSession.exam_id == exam.id)
        .group_by(ProctoringIncident.session_id)
        .subquery()
    )
    order = {
        "created": (ExamSession.created_at.desc(), ExamSession.id),
        "risk": (
            SessionRisk.score.is_(None),
            SessionRisk.score.desc(),
            func.coalesce(counts.c.open_incidents, 0).desc(),
            User.full_name,
        ),
        "name": (User.full_name, ExamSession.attempt_number),
        "status": (
            case(
                *[(ExamSession.status == str(key), value) for key, value in STATUS_ORDER.items()],
                else_=99,
            ),
            User.full_name,
        ),
    }[sort]
    total = await db.scalar(
        select(func.count(ExamSession.id)).where(ExamSession.exam_id == exam.id)
    )
    rows = (
        await db.execute(
            select(
                ExamSession,
                User.full_name,
                SessionRisk.score,
                SessionRisk.profile,
                func.coalesce(counts.c.open_incidents, 0),
                func.coalesce(counts.c.technical_incidents, 0),
                func.coalesce(counts.c.escalated_incidents, 0),
            )
            .join(User, User.id == ExamSession.student_id)
            .outerjoin(SessionRisk, SessionRisk.session_id == ExamSession.id)
            .outerjoin(counts, counts.c.session_id == ExamSession.id)
            .where(ExamSession.exam_id == exam.id)
            .order_by(*order)
            .limit(limit)
            .offset(offset)
        )
    ).all()
    session_ids = [row[0].id for row in rows]
    identity = await latest_identity_status(db, session_ids)
    groups = await groups_by_user(db, [row[0].student_id for row in rows])
    answered = await answered_counts(db, session_ids)
    events = await last_events(db, session_ids)
    exam_questions = int(
        await db.scalar(
            select(func.count()).select_from(ExamQuestion).where(ExamQuestion.exam_id == exam.id)
        )
        or 0
    )
    response.headers["X-Total-Count"] = str(int(total or 0))
    requires_identity = exam.requires_identity_check

    def question_count(session: ExamSession) -> int | None:
        if session.started_at is None:
            return None
        selected = session.selected_question_ids
        return len(selected) if selected else exam_questions

    return [
        SessionMonitorRow(
            id=session.id,
            student_id=session.student_id,
            student_name=full_name,
            attempt_number=session.attempt_number,
            status=session.status,
            started_at=session.started_at,
            server_deadline=session.server_deadline,
            submitted_at=session.submitted_at,
            last_heartbeat_at=session.last_heartbeat_at,
            risk_score=float(score) if score is not None else None,
            risk_profile=profile,
            open_incidents=int(open_count or 0),
            technical_incidents=int(technical_count or 0),
            escalated_incidents=int(escalated_count or 0),
            grading_status=session.grading_status,
            sensors=session.sensor_status_json,
            sensor_updated_at=session.sensor_updated_at,
            identity_status=identity.get(session.id, "NONE" if requires_identity else None),
            termination_reason=session.termination_reason,
            proctoring_mode=session_mode(session),
            processing_profile=attempt_profile(session),
            groups=groups.get(session.student_id, []),
            answered_count=answered.get(session.id, 0),
            question_count=question_count(session),
            last_event_type=events[session.id][0] if session.id in events else None,
            last_event_at=events[session.id][1] if session.id in events else None,
        )
        for (
            session,
            full_name,
            score,
            profile,
            open_count,
            technical_count,
            escalated_count,
        ) in rows
    ]


@router.get("/sessions/{session_id}/events", response_model=list[SessionEventResponse])
async def session_events(
    session_id: str,
    after_sequence: int | None = Query(default=None),
    limit: int = Query(default=500, ge=1, le=1000),
    types: str | None = Query(default=None, max_length=600),
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> list[SessionEventResponse]:
    """Лента событий сессии в хронологическом порядке (ручные события проктора — тоже)."""
    session = await authorize_session(db, principal, session_id)
    statement = (
        select(ProctoringEvent, IncidentEvent.incident_id)
        .outerjoin(IncidentEvent, IncidentEvent.event_id == ProctoringEvent.id)
        .where(ProctoringEvent.session_id == session.id)
        .order_by(ProctoringEvent.started_at, ProctoringEvent.sequence_number)
        .limit(limit)
    )
    if after_sequence is not None:
        statement = statement.where(ProctoringEvent.sequence_number > after_sequence)
    if types:
        requested = [item.strip() for item in types.split(",") if item.strip()]
        unknown = [item for item in requested if item not in EVENT_TYPES]
        if unknown:
            raise api_error(422, "EVENT_TYPE_UNKNOWN", "Unknown event type", values=unknown)
        statement = statement.where(ProctoringEvent.event_type.in_(requested))
    rows = (await db.execute(statement)).all()
    return [
        SessionEventResponse(
            id=event.id,
            sequence_number=event.sequence_number,
            event_type=event.event_type,
            source=event.source,
            severity=event.severity,
            started_at=event.started_at,
            ended_at=event.ended_at,
            confidence=float(event.confidence) if event.confidence is not None else None,
            quality_score=float(event.quality_score) if event.quality_score is not None else None,
            model_version=event.model_version,
            payload=event.payload_json or {},
            incident_id=incident_id,
            created_at=event.created_at,
        )
        for event, incident_id in rows
    ]
