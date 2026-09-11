"""Инциденты (ТЗ §9, §15, §16, §35): группировка событий, ручные инциденты, review, эскалация, timeline."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from risk_engine import RiskEngine
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..api.deps import CurrentUser
from ..core import metrics
from ..core.audit import write_audit
from ..core.errors import Forbidden, InvalidTransition, NotFound
from ..core.rbac import Perm
from ..core.states import IncidentStatus, SessionStatus, assert_transition, event_index
from ..core.time import from_epoch, iso, utcnow
from ..models.auth import User
from ..models.exam import ExamSession
from ..models.proctoring import Incident, IncidentEvent, IncidentReview, MediaFile, ProctoringEvent, SessionMessage
from ..schemas.incidents import ManualIncidentIn
from ..ws.publish import publish_event
from . import openproctor
from . import risk as risk_service
from . import verdict as verdict_service

OPEN_STATES = {IncidentStatus.NEW, IncidentStatus.AUTO_GROUPED, IncidentStatus.NEEDS_REVIEW}
DECISION_STATES = {IncidentStatus.CONFIRMED, IncidentStatus.REJECTED, IncidentStatus.INCONCLUSIVE}
SEVERITY_ORDER = {"low": 0, "medium": 1, "high": 2}


def _summary(primary_type: str, factors: dict[str, int], started_at: float, ended_at: float) -> str:
    desc = event_index().get(primary_type, {}).get("description_ru", primary_type)
    n = sum(factors.values())
    dur = max(0, int(ended_at - started_at))
    return f"{desc}: {n} соб., {dur} с"


async def _incident_payload(inc: Incident) -> dict[str, Any]:
    return {
        "incident_id": inc.id, "type": inc.incident_type, "family": inc.family, "severity": inc.severity, "status": inc.status.value, "started_at": iso(inc.started_at), "ended_at": iso(inc.ended_at),
        "factors": inc.factors, "is_technical": inc.is_technical, "escalated": inc.escalated, "evidence_pending": inc.evidence_expected, "source": inc.source, "summary": inc.summary,
    }


async def _advance_to_review(db: AsyncSession, inc: Incident) -> None:
    for target in (IncidentStatus.AUTO_GROUPED, IncidentStatus.NEEDS_REVIEW):
        if inc.status.value != target.value and target.value in __import__("app.core.states", fromlist=["states_document"]).states_document()["incident"]["transitions"].get(inc.status.value, []):
            inc.status = target
    db.add(inc)


async def process_session_incidents(db: AsyncSession, session: ExamSession, now: datetime | None = None) -> list[Incident]:
    """Инкрементальная группировка событий сессии в инциденты через Risk Engine (ТЗ §15: близкие события объединяются).

    Профиль без temporal confirmation и порога качества (ADR-022, как в OpenProctorAI): каждое нарушение сразу
    попадает в очередь проктора (NEEDS_REVIEW). Кроме окна merge берутся все ещё не сгруппированные события —
    иначе события из офлайн-очереди, пришедшие позже окна, не попали бы ни в один инцидент.
    """
    now = now or utcnow()
    profile = risk_service.instant_profile(risk_service.profile_for_session(session))
    engine = RiskEngine(profile)
    lookback = profile.window_seconds + profile.incident_merge_gap_seconds
    rows = await risk_service.window_events(db, session, now, lookback, exclude_rejected=True)
    seen = {r.id for r in rows}
    late = (await db.execute(select(ProctoringEvent).where(ProctoringEvent.session_id == session.id, ProctoringEvent.incident_id.is_(None)).order_by(ProctoringEvent.started_at))).scalars().all()
    rows = sorted([*rows, *(r for r in late if r.id not in seen)], key=lambda r: r.started_at)
    if not rows:
        return []
    by_id = {r.id: r for r in rows}
    groups = engine.group_incidents(risk_service.to_risk_events(rows), now=risk_service.epoch(now))
    created: list[Incident] = []
    for g in groups:
        evs = [by_id[i] for i in g.event_ids if i in by_id]
        unassigned = [e for e in evs if e.incident_id is None]
        existing_ids = {e.incident_id for e in evs if e.incident_id}
        incident: Incident | None = None
        if existing_ids:
            cands = (await db.execute(select(Incident).where(Incident.id.in_(existing_ids)).order_by(Incident.started_at))).scalars().all()
            incident = next((c for c in cands if c.status in OPEN_STATES), None)
        if incident is None and not unassigned:
            continue
        factors = {"event_types": g.factors, "co_occurring_families": g.co_occurring_families, "escalated": g.escalated, "base_severity": g.base_severity, "signals": sorted({event_index().get(t, {}).get("signal", t) for t in g.factors})}
        # вклад инцидента — формула OpenProctorAI по его событиям (ADR-022); технические в academic risk не входят
        contribution = openproctor.evaluate(risk_service.scored(evs)).score if g.category != "technical" else 0.0
        if incident is None:
            incident = Incident(
                organization_id=session.organization_id, session_id=session.id, exam_id=session.exam_id, incident_type=g.primary_type, family=g.family, status=IncidentStatus.NEW, severity=g.severity, base_severity=g.base_severity,
                is_technical=(g.category == "technical"), escalated=g.escalated, started_at=from_epoch(g.started_at), ended_at=from_epoch(g.ended_at), summary=_summary(g.primary_type, g.factors, g.started_at, g.ended_at), factors=factors,
                risk_contribution=round(contribution, 4), max_confidence=g.max_confidence, mean_quality=g.mean_quality, source="auto", evidence_expected=(g.category != "technical" and g.severity != "low"), group_key=g.key,
            )
            db.add(incident)
            await db.flush()
            await _advance_to_review(db, incident)
            created.append(incident)
            metrics.incidents_total.labels(incident.severity, "technical" if incident.is_technical else "academic").inc()
        else:
            if SEVERITY_ORDER.get(g.severity, 0) > SEVERITY_ORDER.get(incident.severity, 0):
                incident.severity = g.severity
            incident.escalated = incident.escalated or g.escalated
            incident.ended_at = max(incident.ended_at or from_epoch(g.ended_at), from_epoch(g.ended_at))
            incident.factors = factors
            incident.summary = _summary(incident.incident_type, g.factors, risk_service.epoch(incident.started_at) or g.started_at, g.ended_at)
            incident.risk_contribution = max(incident.risk_contribution, round(contribution, 4))
            incident.max_confidence = max(incident.max_confidence or 0.0, g.max_confidence)
            db.add(incident)
        for e in unassigned:
            e.incident_id = incident.id
            db.add(e)
            db.add(IncidentEvent(incident_id=incident.id, event_id=e.id))
    await db.flush()
    for inc in created:
        await publish_event("incident.created", await _incident_payload(inc), session_id=session.id, exam_id=session.exam_id, organization_id=session.organization_id)
    return created


async def create_manual(db: AsyncSession, user: CurrentUser, session: ExamSession, data: ManualIncidentIn) -> Incident:
    """Ручной incident проктора (ТЗ §9) — PROCTOR_MANUAL событие + инцидент NEEDS_REVIEW."""
    if session.status in (SessionStatus.CREATED, SessionStatus.SYSTEM_CHECK):
        raise InvalidTransition("Сессия ещё не начата")
    now = utcnow()
    started = data.started_at or now
    ended = data.ended_at or started
    event = ProctoringEvent(
        organization_id=session.organization_id, session_id=session.id, event_type="PROCTOR_MANUAL", source="proctor", detector="manual", started_at=started, ended_at=ended, confidence=1.0, quality_score=1.0,
        severity=data.severity, severity_score=openproctor.severity_for("PROCTOR_MANUAL"), is_technical=False, payload_json={"comment": data.comment, "observed_type": data.observed_type}, client_event_id=f"manual-{user.id}-{int(now.timestamp() * 1000)}", sequence_no=session.last_event_seq, created_by=user.id,
    )
    db.add(event)
    await db.flush()
    inc = Incident(
        organization_id=session.organization_id, session_id=session.id, exam_id=session.exam_id, incident_type=data.observed_type or "PROCTOR_MANUAL", family="manual", status=IncidentStatus.NEW, severity=data.severity, base_severity=data.severity,
        is_technical=False, escalated=False, started_at=started, ended_at=ended, summary=f"Ручной инцидент проктора: {data.comment[:120]}", factors={"event_types": {"PROCTOR_MANUAL": 1}, "comment": data.comment, "observed_type": data.observed_type},
        risk_contribution=0.0, max_confidence=1.0, mean_quality=1.0, created_by=user.id, source="manual", evidence_expected=True, group_key=f"manual:{event.id}",
    )
    db.add(inc)
    await db.flush()
    inc.status = IncidentStatus.NEEDS_REVIEW
    event.incident_id = inc.id
    db.add_all([inc, event, IncidentEvent(incident_id=inc.id, event_id=event.id)])
    await db.flush()
    metrics.incidents_total.labels(inc.severity, "academic").inc()
    await write_audit(db, action="incident.create_manual", object_type="incident", object_id=inc.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id, new_values={"session_id": session.id, "severity": data.severity, "comment": data.comment}, ip=user.ip)
    await publish_event("incident.created", await _incident_payload(inc), session_id=session.id, exam_id=session.exam_id, organization_id=session.organization_id)
    await risk_service.evaluate_session(db, session)
    return inc


async def get_incident(db: AsyncSession, user: CurrentUser, incident_id: str) -> Incident:
    inc = (await db.execute(select(Incident).options(selectinload(Incident.events).selectinload(IncidentEvent.event), selectinload(Incident.reviews), selectinload(Incident.media)).where(Incident.id == incident_id, Incident.organization_id == user.organization_id))).scalar_one_or_none()
    if inc is None:
        raise NotFound("Инцидент не найден")
    return inc


async def list_incidents(
    db: AsyncSession, user: CurrentUser, *, exam_id: str | None = None, session_id: str | None = None, status: str | None = None, severity: str | None = None,
    incident_type: str | None = None, family: str | None = None, is_technical: bool | None = None, since: datetime | None = None, until: datetime | None = None,
    escalated_to: str | None = None, page: int = 1, page_size: int = 50,
) -> tuple[list[Incident], int]:
    stmt = select(Incident).where(Incident.organization_id == user.organization_id)
    if exam_id:
        stmt = stmt.where(Incident.exam_id == exam_id)
    if session_id:
        stmt = stmt.where(Incident.session_id == session_id)
    if status:
        stmt = stmt.where(Incident.status == status)
    if severity:
        stmt = stmt.where(Incident.severity == severity)
    if incident_type:
        stmt = stmt.where(Incident.incident_type == incident_type)
    if family:
        stmt = stmt.where(Incident.family == family)
    if is_technical is not None:
        stmt = stmt.where(Incident.is_technical.is_(is_technical))
    if since:
        stmt = stmt.where(Incident.started_at >= since)
    if until:
        stmt = stmt.where(Incident.started_at <= until)
    if escalated_to:
        stmt = stmt.where(Incident.escalated_to == escalated_to)
    total = (await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one()
    rows = (await db.execute(stmt.order_by(Incident.started_at.desc()).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    return list(rows), total


async def review(db: AsyncSession, user: CurrentUser, incident: Incident, *, decision: str, comment: str | None, severity_override: str | None) -> Incident:
    """Подтверждение/отклонение/inconclusive без изменения исходной записи (ТЗ §9): append-only IncidentReview."""
    target = IncidentStatus(decision)
    if incident.status in DECISION_STATES and not user.has(Perm.INCIDENTS_FINAL):
        raise Forbidden("Изменить принятое решение может только экзаменационная комиссия")
    if incident.status == IncidentStatus.APPEALED:
        raise InvalidTransition("Инцидент на апелляции: решение принимается через процедуру апелляции")
    if incident.status in (IncidentStatus.NEW, IncidentStatus.AUTO_GROUPED):
        await _advance_to_review(db, incident)
    assert_transition("incident", incident.status.value, target.value)
    previous = incident.status.value
    incident.status = target
    incident.last_decision = target.value
    incident.last_reviewed_at = utcnow()
    if severity_override:
        incident.severity = severity_override
    db.add(IncidentReview(incident_id=incident.id, reviewer_id=user.id, reviewer_role=user.primary_role, decision=target.value, previous_status=previous, new_status=target.value, comment=comment, severity_override=severity_override))
    db.add(incident)
    await db.flush()
    await write_audit(db, action="incident.review", object_type="incident", object_id=incident.id, actor_id=user.id, actor_role=user.primary_role, organization_id=incident.organization_id, old_values={"status": previous, "severity": incident.base_severity}, new_values={"status": target.value, "decision": target.value, "comment": comment, "severity_override": severity_override}, ip=user.ip, user_agent=user.user_agent)
    await publish_event("incident.reviewed", {"incident_id": incident.id, "decision": target.value, "reviewer_id": user.id, "reviewer_role": user.primary_role, "comment": comment, "reviewed_at": iso(incident.last_reviewed_at)}, session_id=incident.session_id, exam_id=incident.exam_id)
    session = (await db.execute(select(ExamSession).where(ExamSession.id == incident.session_id))).scalar_one()
    if session.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED):
        await risk_service.recompute_session_risk(db, session.id)
        # отклонённый инцидент выпадает из вердикта; решение человека (verdict_override) не перезаписывается
        await verdict_service.recompute(db, session)
    else:
        await risk_service.evaluate_session(db, session)
    return incident


async def escalate(db: AsyncSession, user: CurrentUser, incident: Incident, *, to: str, comment: str | None) -> Incident:
    if incident.status == IncidentStatus.RESOLVED:
        raise InvalidTransition("Инцидент уже закрыт")
    if incident.status in (IncidentStatus.NEW, IncidentStatus.AUTO_GROUPED):
        await _advance_to_review(db, incident)
    incident.escalated_to = to
    incident.escalated_by = user.id
    incident.escalated_at = utcnow()
    db.add(IncidentReview(incident_id=incident.id, reviewer_id=user.id, reviewer_role=user.primary_role, decision="ESCALATED", previous_status=incident.status.value, new_status=incident.status.value, comment=f"→ {to}: {comment or ''}"))
    db.add(incident)
    await db.flush()
    await write_audit(db, action="incident.escalate", object_type="incident", object_id=incident.id, actor_id=user.id, actor_role=user.primary_role, organization_id=incident.organization_id, new_values={"to": to, "comment": comment}, ip=user.ip)
    return incident


async def resolve(db: AsyncSession, user: CurrentUser, incident: Incident, *, comment: str | None) -> Incident:
    if incident.status == IncidentStatus.APPEALED and not user.has(Perm.INCIDENTS_FINAL):
        raise Forbidden("Закрыть апеллированный инцидент может только комиссия")
    assert_transition("incident", incident.status.value, IncidentStatus.RESOLVED.value)
    previous = incident.status.value
    incident.status = IncidentStatus.RESOLVED
    db.add(IncidentReview(incident_id=incident.id, reviewer_id=user.id, reviewer_role=user.primary_role, decision="RESOLVED", previous_status=previous, new_status="RESOLVED", comment=comment))
    db.add(incident)
    await db.flush()
    await write_audit(db, action="incident.resolve", object_type="incident", object_id=incident.id, actor_id=user.id, actor_role=user.primary_role, organization_id=incident.organization_id, old_values={"status": previous}, new_values={"status": "RESOLVED", "comment": comment}, ip=user.ip)
    return incident


async def incident_detail(db: AsyncSession, user: CurrentUser, incident_id: str) -> dict[str, Any]:
    inc = await get_incident(db, user, incident_id)
    session = (await db.execute(select(ExamSession).where(ExamSession.id == inc.session_id))).scalar_one()
    student = (await db.execute(select(User).where(User.id == session.user_id))).scalar_one()
    return {"incident": inc, "events": [ie.event for ie in sorted(inc.events, key=lambda x: x.event.started_at)], "reviews": list(inc.reviews), "media": [m for m in inc.media if m.deleted_at is None], "student": {"id": student.id, "full_name": student.full_name, "student_id": student.student_id}, "session_status": session.status.value}


async def session_timeline(db: AsyncSession, session: ExamSession) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    for e in (await db.execute(select(ProctoringEvent).where(ProctoringEvent.session_id == session.id).order_by(ProctoringEvent.started_at))).scalars().all():
        items.append({"ts": e.started_at, "kind": "event", "id": e.id, "title": e.event_type, "severity": e.severity, "is_technical": e.is_technical, "ended_at": e.ended_at, "data": {"confidence": e.confidence, "quality": e.quality_score, "detector": e.detector, "incident_id": e.incident_id, "source": e.source}})
    for inc in (await db.execute(select(Incident).options(selectinload(Incident.reviews)).where(Incident.session_id == session.id).order_by(Incident.started_at))).scalars().all():
        items.append({"ts": inc.started_at, "kind": "incident", "id": inc.id, "title": inc.summary or inc.incident_type, "severity": inc.severity, "is_technical": inc.is_technical, "ended_at": inc.ended_at, "data": {"status": inc.status.value, "type": inc.incident_type, "factors": inc.factors, "risk_contribution": inc.risk_contribution}})
        for r in inc.reviews:
            items.append({"ts": r.created_at, "kind": "review", "id": r.id, "title": f"{r.decision} ({r.reviewer_role or ''})", "severity": None, "is_technical": None, "ended_at": None, "data": {"incident_id": inc.id, "comment": r.comment, "reviewer_id": r.reviewer_id}})
    for m in (await db.execute(select(MediaFile).where(MediaFile.session_id == session.id, MediaFile.deleted_at.is_(None)).order_by(MediaFile.created_at))).scalars().all():
        items.append({"ts": m.started_at or m.created_at, "kind": "media", "id": m.id, "title": m.media_kind, "severity": None, "is_technical": None, "ended_at": m.ended_at, "data": {"status": m.status.value, "incident_id": m.incident_id, "duration_ms": m.duration_ms, "sha256_verified": m.sha256_verified}})
    for msg in (await db.execute(select(SessionMessage).where(SessionMessage.session_id == session.id).order_by(SessionMessage.created_at))).scalars().all():
        items.append({"ts": msg.created_at, "kind": "message", "id": msg.id, "title": msg.text[:80], "severity": None, "is_technical": None, "ended_at": None, "data": {"kind": msg.kind, "sender_role": msg.sender_role}})
    for ts, title in ((session.started_at, "IN_PROGRESS"), (session.submitted_at, "SUBMITTING"), (session.completed_at, "COMPLETED"), (session.terminated_at, "TERMINATED")):
        if ts:
            items.append({"ts": ts, "kind": "status", "id": None, "title": title, "severity": None, "is_technical": None, "ended_at": None, "data": {}})
    items.sort(key=lambda x: x["ts"])
    return items
