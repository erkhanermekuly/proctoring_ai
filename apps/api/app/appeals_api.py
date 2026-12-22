"""Апелляции: студент обжалует подтверждённый инцидент, комиссия принимает решение.

Текст апелляции хранится в таблице appeals (одна апелляция на инцидент), решение комиссии —
отдельной записью incident_reviews и в appeal.status (UPHELD/OVERTURNED); исходные события
неизменны. Разделение обязанностей: апелляцию не может разрешить тот, кто подтвердил
инцидент (409 SEPARATION_OF_DUTIES).
"""

from fastapi import APIRouter, Depends, Query, Request, Response
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.appeals_service import resolve
from app.appeals_views import appeal_detail, appeal_rows_query, summary
from app.audit import add_audit_log
from app.authz import accessible_exam_filter, owned_session
from app.broker import iso_z, publish_session_event
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.evidence_retention import appeal_window_end
from app.models import (
    Appeal,
    AppealStatus,
    Exam,
    ExamSession,
    IncidentReview,
    IncidentStatus,
    ProctoringIncident,
    uuid_str,
)
from app.processing_policy import attempt_profile, local_processing
from app.schemas import (
    IncidentAppealRequest,
    IncidentResolveRequest,
    IncidentReviewResponse,
    StudentIncidentResponse,
)
from app.schemas_proctoring import (
    AppealDetailResponse,
    AppealResolveRequest,
    AppealSummaryResponse,
    StudentAppealResponse,
)
from app.session_rules import FINISHED_SESSION_STATUSES
from app.timeutils import utc_now

router = APIRouter(tags=["appeals"])

STUDENT_VISIBLE_INCIDENT_STATUSES = (
    IncidentStatus.CONFIRMED,
    IncidentStatus.APPEALED,
    IncidentStatus.RESOLVED,
)
APPEAL_STATUSES = {item.value for item in AppealStatus}


async def confirmations(
    db: AsyncSession, session: ExamSession, incident_ids: list[str]
) -> dict[str, IncidentReview]:
    """Почему эпизод подтвердили — для студента, без имени проверяющего.

    Только профили без видео: там это единственное основание, которое можно показать. В
    SERVER_ASSISTED прежние обоснования писались для комиссии, задним числом их не открываем."""
    if not incident_ids or not local_processing(attempt_profile(session)):
        return {}
    rows = await db.scalars(
        select(IncidentReview)
        .where(
            IncidentReview.incident_id.in_(incident_ids),
            IncidentReview.decision == IncidentStatus.CONFIRMED,
        )
        .order_by(IncidentReview.created_at)
    )
    return {row.incident_id: row for row in rows}


def student_incident(
    incident: ProctoringIncident,
    appeal: Appeal | None,
    session: ExamSession | None = None,
    confirmed: IncidentReview | None = None,
) -> StudentIncidentResponse:
    appeal_until = (
        appeal_window_end(session, incident)
        if session is not None and appeal is None and incident.status == IncidentStatus.CONFIRMED
        else None
    )
    return StudentIncidentResponse(
        id=incident.id,
        title=incident.title,
        severity=incident.severity,
        status=incident.status,
        started_at=incident.started_at,
        ended_at=incident.ended_at,
        event_count=incident.event_count,
        primary_event_type=incident.primary_event_type,
        appeal_id=appeal.id if appeal else None,
        appeal_status=appeal.status if appeal else None,
        appeal_rationale=appeal.rationale if appeal else None,
        resolution_rationale=appeal.resolution_rationale if appeal else None,
        resolved_at=appeal.resolved_at if appeal else None,
        appeal_until=appeal_until,
        processing_profile=attempt_profile(session) if session is not None else None,
        decision_rationale=confirmed.rationale if confirmed else None,
        decided_at=confirmed.created_at if confirmed else None,
    )


@router.get("/me/sessions/{session_id}/incidents", response_model=list[StudentIncidentResponse])
async def my_session_incidents(
    session_id: str,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> list[StudentIncidentResponse]:
    """Подтверждённые инциденты завершённой сессии — основание для апелляции."""
    session = await owned_session(db, session_id, principal)
    if session.status not in FINISHED_SESSION_STATUSES:
        return []
    incidents = list(
        await db.scalars(
            select(ProctoringIncident)
            .where(
                ProctoringIncident.session_id == session.id,
                ProctoringIncident.status.in_([str(s) for s in STUDENT_VISIBLE_INCIDENT_STATUSES]),
            )
            .order_by(ProctoringIncident.started_at)
        )
    )
    appeals = {
        appeal.incident_id: appeal
        for appeal in await db.scalars(select(Appeal).where(Appeal.session_id == session.id))
    }
    reasons = await confirmations(db, session, [item.id for item in incidents])
    return [
        student_incident(item, appeals.get(item.id), session, reasons.get(item.id))
        for item in incidents
    ]


@router.post("/incidents/{incident_id}/appeal", response_model=StudentIncidentResponse)
async def appeal_incident(
    incident_id: str,
    payload: IncidentAppealRequest,
    request: Request,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> StudentIncidentResponse:
    organization_id, student_id = principal.organization_id, principal.user.id
    row = (
        await db.execute(
            select(ProctoringIncident, ExamSession)
            .join(ExamSession, ExamSession.id == ProctoringIncident.session_id)
            .where(
                ProctoringIncident.id == incident_id,
                ExamSession.student_id == student_id,
                ExamSession.organization_id == organization_id,
            )
            .with_for_update(of=ProctoringIncident)
        )
    ).first()
    if row is None:
        raise api_error(404, "INCIDENT_NOT_FOUND", "Incident not found")
    incident, session = row
    if session.status not in FINISHED_SESSION_STATUSES:
        raise api_error(409, "APPEAL_NOT_ALLOWED", "Appeals are accepted after the exam")
    # Повторная подача: по контракту APPEAL_EXISTS (статус инцидента уже APPEALED/RESOLVED).
    if await db.scalar(select(Appeal.id).where(Appeal.incident_id == incident_id)) is not None:
        raise api_error(409, "APPEAL_EXISTS", "The incident has already been appealed")
    if incident.status != IncidentStatus.CONFIRMED:
        raise api_error(409, "INCIDENT_NOT_APPEALABLE", "Only confirmed incidents can be appealed")
    appeal_until = appeal_window_end(session, incident)
    if utc_now() > appeal_until:
        # Окно апелляции = срок хранения записи: после него запись удалена, спор невозможен.
        raise api_error(
            409,
            "APPEAL_WINDOW_CLOSED",
            "The appeal period has ended",
            appeal_until=iso_z(appeal_until),
        )
    session_id = incident.session_id
    appeal = Appeal(
        id=uuid_str(),
        organization_id=organization_id,
        incident_id=incident_id,
        session_id=session_id,
        student_id=student_id,
        rationale=payload.rationale.strip(),
        status=AppealStatus.OPEN,
        created_at=utc_now(),
    )
    db.add(appeal)
    incident.status = IncidentStatus.APPEALED
    incident.updated_at = appeal.created_at
    reasons = await confirmations(db, session, [incident.id])
    result = student_incident(incident, appeal, session, reasons.get(incident.id))
    add_audit_log(
        db,
        request=request,
        action="incident.appealed",
        object_type="proctoring_incident",
        object_id=incident_id,
        organization_id=organization_id,
        actor_id=student_id,
        old_values={"status": IncidentStatus.CONFIRMED},
        new_values={"status": IncidentStatus.APPEALED, "appeal_id": appeal.id},
    )
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise api_error(409, "APPEAL_EXISTS", "The incident has already been appealed") from None
    await publish_session_event(
        session_id,
        "incident.appealed",
        {
            "incident_id": incident_id,
            "status": IncidentStatus.APPEALED,
            "appeal_id": result.appeal_id,
        },
        audience="review",
    )
    return result


@router.get("/me/appeals", response_model=list[StudentAppealResponse])
async def my_appeals(
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> list[StudentAppealResponse]:
    rows = (
        await db.execute(
            appeal_rows_query()
            .where(
                Appeal.student_id == principal.user.id,
                Appeal.organization_id == principal.organization_id,
            )
            .order_by(Appeal.created_at.desc())
            .limit(200)
        )
    ).all()
    return [
        StudentAppealResponse(
            id=appeal.id,
            incident_id=appeal.incident_id,
            session_id=appeal.session_id,
            exam_id=exam_id,
            exam_title=exam_title,
            incident_title=incident.title,
            primary_event_type=incident.primary_event_type,
            status=appeal.status,
            rationale=appeal.rationale,
            created_at=appeal.created_at,
            resolved_at=appeal.resolved_at,
            resolution_rationale=appeal.resolution_rationale,
        )
        for appeal, incident, exam_id, exam_title, _ in rows
    ]


@router.get("/appeals", response_model=list[AppealSummaryResponse])
async def list_appeals(
    response: Response,
    appeal_status: str | None = Query(default=None, alias="status", max_length=60),
    exam_id: str | None = Query(default=None, max_length=36),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    principal: Principal = Depends(require_permission("appeals.resolve")),
    db: AsyncSession = Depends(get_db),
) -> list[AppealSummaryResponse]:
    statuses = [item.strip() for item in (appeal_status or "").split(",") if item.strip()]
    if any(item not in APPEAL_STATUSES for item in statuses):
        raise api_error(422, "APPEAL_STATUS_UNKNOWN", "Unknown appeal status")
    conditions = [
        Appeal.organization_id == principal.organization_id,
        accessible_exam_filter(principal),
    ]
    if statuses:
        conditions.append(Appeal.status.in_(statuses))
    if exam_id:
        conditions.append(Exam.id == exam_id)
    query = appeal_rows_query().where(*conditions)
    total = await db.scalar(select(func.count()).select_from(query.subquery()))
    rows = (
        await db.execute(
            query.order_by(Appeal.created_at.desc(), Appeal.id).limit(limit).offset(offset)
        )
    ).all()
    response.headers["X-Total-Count"] = str(int(total or 0))
    return [summary(*row) for row in rows]


async def _load_appeal(db: AsyncSession, principal: Principal, appeal_id: str):  # noqa: ANN202
    row = (
        await db.execute(
            appeal_rows_query().where(
                Appeal.id == appeal_id,
                Appeal.organization_id == principal.organization_id,
                accessible_exam_filter(principal),
            )
        )
    ).first()
    if row is None:
        raise api_error(404, "APPEAL_NOT_FOUND", "Appeal not found")
    return row


@router.get("/appeals/{appeal_id}", response_model=AppealDetailResponse)
async def get_appeal(
    appeal_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("appeals.resolve")),
    db: AsyncSession = Depends(get_db),
) -> AppealDetailResponse:
    appeal, incident, *_ = await _load_appeal(db, principal, appeal_id)
    detail = await appeal_detail(
        db, appeal, incident, organization_id=principal.organization_id, user_id=principal.user.id
    )
    add_audit_log(
        db,
        request=request,
        action="appeal.viewed",
        object_type="appeal",
        object_id=appeal_id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"evidence_urls_issued": [item.id for item in detail.evidence]},
    )
    await db.commit()
    return detail


@router.post("/appeals/{appeal_id}/resolve", response_model=IncidentReviewResponse)
async def resolve_appeal_by_id(
    appeal_id: str,
    payload: AppealResolveRequest,
    request: Request,
    principal: Principal = Depends(require_permission("appeals.resolve")),
    db: AsyncSession = Depends(get_db),
) -> IncidentReviewResponse:
    appeal, *_ = await _load_appeal(db, principal, appeal_id)
    return await resolve(
        db,
        principal,
        request,
        appeal.incident_id,
        payload.decision,
        payload.rationale,
        payload.idempotency_key,
    )


@router.post("/incidents/{incident_id}/resolve", response_model=IncidentReviewResponse)
async def resolve_appeal(
    incident_id: str,
    payload: IncidentResolveRequest,
    request: Request,
    principal: Principal = Depends(require_permission("appeals.resolve")),
    db: AsyncSession = Depends(get_db),
) -> IncidentReviewResponse:
    """Прежний адрес решения по апелляции (совместимость); логика — как у /appeals/{id}."""
    return await resolve(
        db,
        principal,
        request,
        incident_id,
        payload.decision,
        payload.rationale,
        payload.idempotency_key,
    )
