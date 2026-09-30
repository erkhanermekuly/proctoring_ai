"""Решение по апелляции: отдельная запись review, статус апелляции, разделение обязанностей."""

from fastapi import Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_incident
from app.broker import publish_session_event
from app.dependencies import Principal
from app.errors import api_error
from app.models import Appeal, IncidentReview, IncidentStatus, uuid_str
from app.schemas import IncidentReviewResponse
from app.timeutils import utc_now


async def resolve(
    db: AsyncSession,
    principal: Principal,
    request: Request,
    incident_id: str,
    decision: str,
    rationale: str,
    idempotency_key: str | None,
) -> IncidentReviewResponse:
    organization_id, resolver_id = principal.organization_id, principal.user.id
    incident = await authorize_incident(db, principal, incident_id, lock=True)
    appeal = await db.scalar(
        select(Appeal).where(Appeal.incident_id == incident_id).with_for_update()
    )
    key = idempotency_key or f"appeal:{appeal.id if appeal else incident_id}"
    existing = await db.scalar(
        select(IncidentReview).where(
            IncidentReview.incident_id == incident_id, IncidentReview.idempotency_key == key
        )
    )
    if existing is not None:
        return IncidentReviewResponse(
            incident_id=incident_id,
            status=incident.status,
            decision=existing.decision,
            reviewer_id=existing.reviewer_id,
            rationale=existing.rationale,
            created_at=existing.created_at,
        )
    if incident.status != IncidentStatus.APPEALED:
        raise api_error(409, "INCIDENT_NOT_APPEALED", "Incident is not under appeal")
    confirmed_by = await db.scalar(
        select(IncidentReview.reviewer_id)
        .where(
            IncidentReview.incident_id == incident_id,
            IncidentReview.decision == IncidentStatus.CONFIRMED,
        )
        .order_by(IncidentReview.created_at.desc())
        .limit(1)
    )
    if confirmed_by == resolver_id:
        raise api_error(
            409,
            "SEPARATION_OF_DUTIES",
            "The reviewer who confirmed the incident cannot resolve its appeal",
        )
    now = utc_now()
    review = IncidentReview(
        id=uuid_str(),
        organization_id=organization_id,
        incident_id=incident_id,
        reviewer_id=resolver_id,
        decision=decision,
        rationale=rationale.strip(),
        previous_status=IncidentStatus.APPEALED,
        idempotency_key=key,
        created_at=now,
    )
    db.add(review)
    session_id = incident.session_id
    incident.status = IncidentStatus.RESOLVED
    incident.updated_at = now
    if appeal is not None:
        appeal.status = decision
        appeal.resolved_by = resolver_id
        appeal.resolved_at = now
        appeal.resolution_rationale = review.rationale
    result = IncidentReviewResponse(
        incident_id=incident_id,
        status=IncidentStatus.RESOLVED,
        decision=decision,
        reviewer_id=resolver_id,
        rationale=review.rationale,
        created_at=now,
    )
    add_audit_log(
        db,
        request=request,
        action="incident.appeal_resolved",
        object_type="proctoring_incident",
        object_id=incident_id,
        organization_id=organization_id,
        actor_id=resolver_id,
        old_values={"status": IncidentStatus.APPEALED},
        new_values={
            "status": IncidentStatus.RESOLVED,
            "decision": decision,
            "appeal_id": appeal.id if appeal else None,
        },
    )
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise api_error(409, "APPEAL_ALREADY_RESOLVED", "Resolution already recorded") from None
    await publish_session_event(
        session_id,
        "incident.resolved",
        {"incident_id": incident_id, "status": IncidentStatus.RESOLVED, "decision": decision},
        audience="review",
    )
    return result
