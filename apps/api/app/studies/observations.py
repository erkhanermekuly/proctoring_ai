"""A05, A06 and A11. Session metadata only. No media, answers or scoring."""

from sqlalchemy import select

from app.event_catalog import is_technical_event
from app.identity_sources import identity_summary
from app.models import (
    EvidenceArtifact,
    ExamSession,
    IncidentEvent,
    IncidentReview,
    ProctoringEvent,
    ProctoringIncident,
)
from app.processing_policy import attempt_profile, local_processing
from app.studies import agents as ai
from app.studies.bank import digest
from app.studies.models import AgentRun
from app.timeutils import utc_now


def evidence_state(profile, attached):
    """A clip is expected only where the frozen profile lets media leave the device."""
    if attached:
        return "AVAILABLE"
    return "NOT_REQUIRED_BY_POLICY" if local_processing(profile) else "MISSING"


def sequence_gaps(numbers):
    """Numbers the device gave to events the server does not hold. The cause is unknown.

    Only gaps inside the received journal are provable: nothing is said about events after the
    last received one, and no event is invented for a missing number.
    """
    gaps, previous = [], 0
    for number in sorted(numbers):
        if number > previous + 1:
            gaps.append(dict(first=previous + 1, last=number - 1))
        previous = number
    return gaps


async def timeline(db, org, sid, incident):
    now = utc_now()
    session = await db.scalar(
        select(ExamSession).where(ExamSession.id == sid, ExamSession.organization_id == org)
    )
    if session is None:
        return None
    profile = attempt_profile(session)
    identity = await identity_summary(db, session)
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

    query = select(ProctoringIncident.id, ProctoringIncident.status).where(
        ProctoringIncident.organization_id == org, ProctoringIncident.session_id == sid
    )
    if incident is not None:
        query = query.where(ProctoringIncident.id == incident)
    statuses = {
        row.id: str(row.status)
        for row in await db.execute(
            query.order_by(ProctoringIncident.started_at, ProctoringIncident.id)
        )
    }
    ids = list(statuses)
    if incident is not None and not ids:
        return None
    decisions = {i: [] for i in ids}
    decided_at = {}
    for iid, decision, at in await db.execute(
        select(IncidentReview.incident_id, IncidentReview.decision, IncidentReview.created_at)
        .where(IncidentReview.incident_id.in_(ids), IncidentReview.organization_id == org)
        .order_by(IncidentReview.created_at, IncidentReview.id)
    ):
        decisions[iid].append(decision)
        decided_at[iid] = at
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
                evidence=evidence_state(profile, e.id in available),
                technical=is_technical_event(e.event_type),
            )
        )
    incidents = [
        dict(id=i, status=statuses[i], decided_at=decided_at.get(i), **ai.disputes(d))
        for i, d in decisions.items()
    ]
    # Only the closed journal of the local profiles numbers every event and has no quarantine.
    gaps = []
    if local_processing(profile):
        gaps = sequence_gaps(
            await db.scalars(
                select(ProctoringEvent.sequence_number).where(
                    ProctoringEvent.organization_id == org,
                    ProctoringEvent.session_id == sid,
                    ProctoringEvent.sequence_number > 0,
                )
            )
        )
    questions = []
    missing = [r["event_id"] for r in rows if r["evidence"] == "MISSING"]
    if missing:
        questions.append("CHECK_GAPS")
    if gaps:
        questions.append("CHECK_SEQUENCE")
    if any(x["uncertain"] for x in incidents):
        questions.append("COMPARE_REVIEWS")
    if identity.unconfirmed:
        questions.append("VERIFY_IDENTITY")
    if identity.continuity_lost_at:
        questions.append("RECHECK_DOCUMENT")
    return dict(
        attempt=digest([org, sid])[:16],
        profile=profile,
        identity=identity.source,
        identity_at=identity.verified_at,
        identity_required=identity.required,
        rechecked_at=identity.rechecked_at,
        continuity_lost_at=identity.continuity_lost_at,
        events=rows,
        incidents=incidents,
        help_reason=help_request.result["reason"] if help_request else None,
        missing=missing,
        sequence_gaps=gaps,
        questions=questions,
    )
