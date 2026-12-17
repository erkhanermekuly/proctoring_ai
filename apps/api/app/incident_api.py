"""Инциденты для проверяющих: очередь с фильтрами, review, эскалация и ручные инциденты.

Решение review хранится отдельной записью (incident_reviews), исходные события неизменны.
Технические инциденты (TECHNICAL) не подтверждаются как нарушение (ТЗ §1, §23). В режиме
RECORDED_REVIEW (ТЗ §5) инциденты рассматриваются после экзамена: пока попытка идёт, review
отклоняется (409 REVIEW_AFTER_EXAM), а эскалация и ручные инциденты — 409
LIVE_PROCTORING_DISABLED (app.proctoring_mode).
"""

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import exists, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import accessible_exam_filter, authorize_incident, authorize_session
from app.broker import iso_z, publish_session_event
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.event_catalog import EVENT_TYPES, MANUAL_EVENT_SOURCE
from app.incidents import incident_responses, is_reviewable, is_technical_incident
from app.metrics import record_incident_created
from app.models import (
    Exam,
    ExamSession,
    IncidentEvent,
    IncidentKind,
    IncidentReview,
    IncidentStatus,
    ProctoringEvent,
    ProctoringIncident,
    SessionStatus,
    uuid_str,
)
from app.proctoring_mode import ensure_live_proctoring, ensure_review_allowed
from app.schemas import IncidentResponse, IncidentReviewRequest, IncidentReviewResponse
from app.schemas_exams import error_responses
from app.schemas_proctoring import IncidentEscalateRequest, ManualIncidentRequest
from app.timeutils import utc_now

router = APIRouter(tags=["incidents"])
INCIDENT_STATUSES = {item.value for item in IncidentStatus}
INCIDENT_KINDS = {item.value for item in IncidentKind}
REVIEW_ERRORS = error_responses(
    {409: ["INCIDENT_NOT_REVIEWABLE", "REVIEW_AFTER_EXAM", "REVIEW_ALREADY_RECORDED"]}
)
ESCALATABLE_STATUSES = frozenset(
    {
        IncidentStatus.NEW,
        IncidentStatus.AUTO_GROUPED,
        IncidentStatus.NEEDS_REVIEW,
        IncidentStatus.INCONCLUSIVE,
    }
)


async def incident_session(db: AsyncSession, incident: ProctoringIncident) -> ExamSession:
    """Сессия уже авторизованного инцидента (режим прокторинга и статус попытки)."""
    session = await db.get(ExamSession, incident.session_id)
    if session is None:  # pragma: no cover - внешний ключ гарантирует наличие сессии
        raise api_error(404, "SESSION_NOT_FOUND", "Session not found")
    return session


def _split(value: str | None, allowed: set[str], code: str) -> list[str]:
    if not value:
        return []
    items = [item.strip() for item in value.split(",") if item.strip()]
    unknown = [item for item in items if item not in allowed]
    if unknown:
        raise api_error(422, code, "Unknown filter value", values=unknown)
    return items


@router.get("/sessions/{session_id}/incidents", response_model=list[IncidentResponse])
async def list_session_incidents(
    session_id: str,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> list[IncidentResponse]:
    session = await authorize_session(db, principal, session_id)
    incidents = list(
        await db.scalars(
            select(ProctoringIncident)
            .where(ProctoringIncident.session_id == session.id)
            .order_by(ProctoringIncident.started_at.desc())
        )
    )
    return await incident_responses(db, incidents)


@router.get("/incidents", response_model=list[IncidentResponse])
async def list_incidents(
    response: Response,
    incident_status: str | None = Query(default=None, alias="status", max_length=200),
    exam_id: str | None = Query(default=None, max_length=36),
    session_id: str | None = Query(default=None, max_length=36),
    kind: str | None = Query(default=None, max_length=60),
    event_type: str | None = Query(default=None, max_length=400),
    escalated: bool | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0, le=100_000),
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> list[IncidentResponse]:
    """Очередь инцидентов по доступным экзаменам; общее число — в X-Total-Count."""
    statuses = _split(incident_status, INCIDENT_STATUSES, "INCIDENT_STATUS_UNKNOWN")
    kinds = _split(kind, INCIDENT_KINDS, "INCIDENT_KIND_UNKNOWN")
    event_types = _split(event_type, set(EVENT_TYPES), "EVENT_TYPE_UNKNOWN")
    conditions = [
        ProctoringIncident.organization_id == principal.organization_id,
        accessible_exam_filter(principal),
    ]
    if statuses:
        conditions.append(ProctoringIncident.status.in_(statuses))
    if kinds:
        conditions.append(ProctoringIncident.kind.in_(kinds))
    if exam_id:
        conditions.append(Exam.id == exam_id)
    if session_id:
        conditions.append(ProctoringIncident.session_id == session_id)
    if escalated is not None:
        conditions.append(
            ProctoringIncident.escalated_to.is_not(None)
            if escalated
            else ProctoringIncident.escalated_to.is_(None)
        )
    if event_types:
        conditions.append(
            exists(
                select(IncidentEvent.event_id)
                .join(ProctoringEvent, ProctoringEvent.id == IncidentEvent.event_id)
                .where(
                    IncidentEvent.incident_id == ProctoringIncident.id,
                    ProctoringEvent.event_type.in_(event_types),
                )
            )
        )
    base = (
        select(ProctoringIncident)
        .join(ExamSession, ExamSession.id == ProctoringIncident.session_id)
        .join(Exam, Exam.id == ExamSession.exam_id)
        .where(*conditions)
    )
    total = await db.scalar(select(func.count()).select_from(base.subquery()))
    incidents = list(
        await db.scalars(
            base.order_by(ProctoringIncident.updated_at.desc(), ProctoringIncident.id)
            .limit(limit)
            .offset(offset)
        )
    )
    response.headers["X-Total-Count"] = str(int(total or 0))
    return await incident_responses(db, incidents)


@router.post(
    "/incidents/{incident_id}/review",
    response_model=IncidentReviewResponse,
    responses=REVIEW_ERRORS,
)
# ТЗ §18 называет метод PATCH: тот же идемпотентный обработчик (idempotency_key в теле).
@router.patch(
    "/incidents/{incident_id}/review",
    response_model=IncidentReviewResponse,
    operation_id="review_incident_patch",
    responses=REVIEW_ERRORS,
)
async def review_incident(
    incident_id: str,
    payload: IncidentReviewRequest,
    request: Request,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> IncidentReviewResponse:
    organization_id, reviewer_id = principal.organization_id, principal.user.id
    incident = await authorize_incident(db, principal, incident_id, lock=True)
    existing = await db.scalar(
        select(IncidentReview).where(
            IncidentReview.incident_id == incident.id,
            IncidentReview.idempotency_key == payload.idempotency_key,
        )
    )
    if existing is not None:
        return IncidentReviewResponse(
            incident_id=incident.id,
            status=incident.status,
            decision=existing.decision,
            reviewer_id=existing.reviewer_id,
            rationale=existing.rationale,
            created_at=existing.created_at,
        )
    if not is_reviewable(incident):
        raise api_error(
            409,
            "INCIDENT_NOT_REVIEWABLE",
            "Incident is not reviewable",
            status=incident.status,
            kind=incident.kind,
        )
    ensure_review_allowed(await incident_session(db, incident))
    previous_status = incident.status
    session_id = incident.session_id
    review = IncidentReview(
        id=uuid_str(),
        organization_id=organization_id,
        incident_id=incident_id,
        reviewer_id=reviewer_id,
        decision=payload.decision,
        rationale=payload.rationale.strip(),
        previous_status=previous_status,
        idempotency_key=payload.idempotency_key,
        created_at=utc_now(),
    )
    db.add(review)
    incident.status = payload.decision
    incident.updated_at = review.created_at
    result = IncidentReviewResponse(
        incident_id=incident_id,
        status=payload.decision,
        decision=review.decision,
        reviewer_id=reviewer_id,
        rationale=review.rationale,
        created_at=review.created_at,
    )
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise api_error(409, "REVIEW_ALREADY_RECORDED", "Review already recorded") from None
    add_audit_log(
        db,
        request=request,
        action="incident.reviewed",
        object_type="proctoring_incident",
        object_id=incident_id,
        organization_id=organization_id,
        actor_id=reviewer_id,
        old_values={"status": previous_status},
        new_values={"status": payload.decision, "review_id": review.id},
    )
    await db.commit()
    await publish_session_event(
        session_id,
        "incident.reviewed",
        {"incident_id": incident_id, "status": payload.decision},
        audience="review",
    )
    return result


@router.post(
    "/incidents/{incident_id}/escalate",
    response_model=IncidentResponse,
    responses=error_responses({409: ["INCIDENT_NOT_ESCALATABLE", "LIVE_PROCTORING_DISABLED"]}),
)
async def escalate_incident(
    incident_id: str,
    payload: IncidentEscalateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("proctoring.control")),
    db: AsyncSession = Depends(get_db),
) -> IncidentResponse:
    """Эскалация преподавателю или комиссии (ТЗ §9); решение по-прежнему за человеком."""
    incident = await authorize_incident(db, principal, incident_id, lock=True)
    if is_technical_incident(incident) or incident.status not in ESCALATABLE_STATUSES:
        raise api_error(
            409, "INCIDENT_NOT_ESCALATABLE", "Incident cannot be escalated", status=incident.status
        )
    ensure_live_proctoring(await incident_session(db, incident))
    previous = incident.escalated_to
    now = utc_now()
    incident.escalated_to = payload.to
    incident.escalated_at = now
    incident.escalation_note = payload.note.strip()
    incident.updated_at = now
    if incident.status in {IncidentStatus.NEW, IncidentStatus.AUTO_GROUPED}:
        incident.status = IncidentStatus.NEEDS_REVIEW
    add_audit_log(
        db,
        request=request,
        action="incident.escalated",
        object_type="proctoring_incident",
        object_id=incident.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        old_values={"escalated_to": previous},
        new_values={"escalated_to": payload.to, "note": incident.escalation_note},
    )
    await db.commit()
    await publish_session_event(
        incident.session_id,
        "incident.escalated",
        {"incident_id": incident.id, "to": payload.to, "escalated_at": iso_z(now)},
        audience="review",
    )
    return (await incident_responses(db, [incident]))[0]


@router.post(
    "/sessions/{session_id}/incidents",
    response_model=IncidentResponse,
    status_code=201,
    responses=error_responses({409: ["SESSION_NOT_STARTED", "LIVE_PROCTORING_DISABLED"]}),
)
async def create_manual_incident(
    session_id: str,
    payload: ManualIncidentRequest,
    request: Request,
    principal: Principal = Depends(require_permission("proctoring.control")),
    db: AsyncSession = Depends(get_db),
) -> IncidentResponse:
    """Ручной инцидент проктора: событие PROCTOR_MANUAL + инцидент MANUAL на review."""
    organization_id, actor_id = principal.organization_id, principal.user.id
    session = await authorize_session(db, principal, session_id, lock=True)
    ensure_live_proctoring(session)
    if session.started_at is None or session.status == SessionStatus.CREATED:
        raise api_error(409, "SESSION_NOT_STARTED", "Session has not started yet")
    lowest = await db.scalar(
        select(func.min(ProctoringEvent.sequence_number)).where(
            ProctoringEvent.session_id == session_id
        )
    )
    # Серверные события нумеруются отрицательными числами: положительные — у клиента.
    sequence = min(int(lowest or 0), 0) - 1
    now = utc_now()
    title = payload.title.strip()
    event = ProctoringEvent(
        id=uuid_str(),
        organization_id=organization_id,
        session_id=session_id,
        sequence_number=sequence,
        event_type="PROCTOR_MANUAL",
        source=MANUAL_EVENT_SOURCE,
        started_at=now,
        ended_at=now,
        confidence=None,
        quality_score=None,
        severity=payload.severity,
        model_version=None,
        payload_json={"title": title, "note": payload.note.strip(), "created_by": actor_id},
        created_at=now,
    )
    incident = ProctoringIncident(
        id=uuid_str(),
        organization_id=organization_id,
        session_id=session_id,
        status=IncidentStatus.NEEDS_REVIEW,
        severity=payload.severity,
        title=title,
        primary_event_type="PROCTOR_MANUAL",
        kind=IncidentKind.MANUAL,
        created_by=actor_id,
        started_at=now,
        ended_at=now,
        event_count=1,
        created_at=now,
        updated_at=now,
    )
    db.add(event)
    db.add(incident)
    await db.flush()
    db.add(IncidentEvent(incident_id=incident.id, event_id=event.id, linked_at=now))
    add_audit_log(
        db,
        request=request,
        action="incident.created_manually",
        object_type="proctoring_incident",
        object_id=incident.id,
        organization_id=organization_id,
        actor_id=actor_id,
        new_values={"session_id": session_id, "severity": payload.severity, "title": title},
    )
    await db.commit()
    record_incident_created("manual")
    await publish_session_event(
        session_id,
        "incident.created",
        {
            "incident_id": incident.id,
            "status": incident.status,
            "severity": incident.severity,
            "primary_event_type": "PROCTOR_MANUAL",
            "kind": IncidentKind.MANUAL,
        },
        audience="review",
    )
    return (await incident_responses(db, [incident]))[0]
