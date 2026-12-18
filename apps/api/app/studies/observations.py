"""A05, A06 and A11. Session metadata only. No media, answers or scoring."""

from sqlalchemy import select

from app.identity_rules import face_decision
from app.models import (
    EvidenceArtifact,
    IdentityCheck,
    IncidentEvent,
    IncidentReview,
    ProctoringEvent,
    ProctoringIncident,
)
from app.studies import agents as ai
from app.studies.bank import digest
from app.studies.models import AgentRun
from app.timeutils import utc_now


async def timeline(db, org, sid, incident):
    now = utc_now()
    check = await db.scalar(
        select(IdentityCheck)
        .where(
            IdentityCheck.organization_id == org,
            IdentityCheck.session_id == sid,
            IdentityCheck.deleted_at.is_(None),
            IdentityCheck.expires_at > now,
            IdentityCheck.status != "PENDING",
        )
        .order_by(IdentityCheck.created_at.desc())
        .limit(1)
    )
    identity = "MANUAL_REVIEW"
    if check and check.status == "VERIFIED":
        if check.reviewed_by:
            identity = "VERIFIED_BY_REVIEWER"
        elif face_decision(check) == "MATCH":
            identity = "MATCH"
    elif check and check.status == "REJECTED":
        identity = "REJECTED"
    help_request = await db.scalar(
        select(AgentRun)
        .where(
            AgentRun.org == org,
            AgentRun.scope_id == sid,
            AgentRun.agent_id == "A05",
            AgentRun.status == "MANUAL_REVIEW",
        )
        .order_by(AgentRun.created_at.desc())
        .limit(1)
    )

    query = select(ProctoringIncident.id).where(
        ProctoringIncident.organization_id == org, ProctoringIncident.session_id == sid
    )
    if incident is not None:
        query = query.where(ProctoringIncident.id == incident)
    ids = list(
        await db.scalars(query.order_by(ProctoringIncident.started_at, ProctoringIncident.id))
    )
    if incident is not None and not ids:
        return None
    decisions = {i: [] for i in ids}
    for iid, decision in await db.execute(
        select(IncidentReview.incident_id, IncidentReview.decision)
        .where(IncidentReview.incident_id.in_(ids), IncidentReview.organization_id == org)
        .order_by(IncidentReview.created_at, IncidentReview.id)
    ):
        decisions[iid].append(decision)
    linked = {}
    for iid, eid in await db.execute(
        select(IncidentEvent.incident_id, IncidentEvent.event_id).where(
            IncidentEvent.incident_id.in_(ids)
        )
    ):
        linked.setdefault(eid, []).append(iid)
    available = {}
    for evidence_id, triggers in await db.execute(
        select(EvidenceArtifact.id, EvidenceArtifact.trigger_event_ids).where(
            EvidenceArtifact.organization_id == org,
            EvidenceArtifact.session_id == sid,
            EvidenceArtifact.status == "AVAILABLE",
            EvidenceArtifact.expires_at > now,
            EvidenceArtifact.deleted_at.is_(None),
        )
    ):
        for trigger in triggers:
            available.setdefault(trigger, []).append(evidence_id)
    events = select(
        ProctoringEvent.id,
        ProctoringEvent.event_type,
        ProctoringEvent.started_at,
        ProctoringEvent.ended_at,
        ProctoringEvent.model_version,
        ProctoringEvent.quality_score,
    ).where(ProctoringEvent.organization_id == org, ProctoringEvent.session_id == sid)
    if incident is not None:
        events = events.where(ProctoringEvent.id.in_(list(linked)))
    rows = []
    for e in await db.execute(events.order_by(ProctoringEvent.started_at, ProctoringEvent.id)):
        rows.append(
            dict(
                event_id=e.id,
                kind=e.event_type,
                start=e.started_at,
                end=e.ended_at,
                version=e.model_version,
                quality=e.quality_score,
                incidents=sorted(linked.get(e.id, [])),
                evidence_ids=sorted(available.get(e.id, [])),
                evidence="AVAILABLE" if e.id in available else "MISSING",
            )
        )
    incidents = [dict(id=i, **ai.disputes(d)) for i, d in decisions.items()]
    questions = []
    missing = [r["event_id"] for r in rows if r["evidence"] == "MISSING"]
    if missing:
        questions.append("CHECK_GAPS")
    if any(x["uncertain"] for x in incidents):
        questions.append("COMPARE_REVIEWS")
    if identity == "MANUAL_REVIEW":
        questions.append("VERIFY_IDENTITY")
    return dict(
        attempt=digest([org, sid])[:16],
        identity=identity,
        events=rows,
        incidents=incidents,
        help_reason=help_request.result["reason"] if help_request else None,
        missing=missing,
        questions=questions,
    )
