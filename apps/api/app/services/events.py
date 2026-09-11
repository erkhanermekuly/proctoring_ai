"""Приём событий прокторинга (ТЗ §13, §14, §23, §24): батч, идемпотентность, sequence, коррекция часов."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core import metrics
from ..core.errors import Forbidden, InvalidTransition
from ..core.states import SessionStatus, event_index
from ..core.time import utcnow
from ..models.exam import ExamSession
from ..models.proctoring import ProctoringEvent
from ..schemas.events import EventBatchIn
from . import incidents as incident_service
from . import openproctor, session_runtime
from . import risk as risk_service

MAX_CLOCK_SKEW_S = 5.0
MAX_FUTURE_S = 5.0


async def ingest(db: AsyncSession, user: CurrentUser, session: ExamSession, batch: EventBatchIn) -> dict[str, Any]:
    if session.user_id != user.id:
        raise Forbidden("События может отправлять только владелец сессии")
    if session.status not in (SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE):
        raise InvalidTransition("События принимаются только во время экзамена")
    now = utcnow()
    offset: timedelta | None = None
    offset_ms: int | None = None
    if batch.client_time is not None:
        delta = now - batch.client_time
        if abs(delta.total_seconds()) > MAX_CLOCK_SKEW_S:
            offset = delta
            offset_ms = int(delta.total_seconds() * 1000)
    catalog = event_index()
    ids = [e.client_event_id for e in batch.events]
    existing = set((await db.execute(select(ProctoringEvent.client_event_id).where(ProctoringEvent.session_id == session.id, ProctoringEvent.client_event_id.in_(ids)))).scalars().all())
    accepted, duplicates, rejected = 0, 0, []
    seen: set[str] = set()
    max_seq = session.last_event_seq
    for ev in batch.events:
        if ev.client_event_id in existing or ev.client_event_id in seen:
            duplicates += 1
            continue
        seen.add(ev.client_event_id)
        spec = catalog.get(ev.event_type)
        if spec is None:
            rejected.append({"client_event_id": ev.client_event_id, "seq": ev.seq, "reason": "unknown_event_type"})
            continue
        severity = ev.severity or spec["severity"]
        if severity not in spec["severity_range"] and ev.event_type != "PROCTOR_MANUAL":
            rejected.append({"client_event_id": ev.client_event_id, "seq": ev.seq, "reason": f"severity_out_of_range:{spec['severity_range']}"})
            continue
        if ev.source == "client_ai" and spec["source"] == "proctor":
            rejected.append({"client_event_id": ev.client_event_id, "seq": ev.seq, "reason": "source_not_allowed"})
            continue
        started = ev.started_at + offset if offset else ev.started_at
        ended = (ev.ended_at + offset) if (offset and ev.ended_at) else ev.ended_at
        if started > now + timedelta(seconds=MAX_FUTURE_S):
            started = now
            if ended and ended > now:
                ended = now
        is_technical = spec["category"] == "technical"
        db.add(ProctoringEvent(
            organization_id=session.organization_id, session_id=session.id, event_type=ev.event_type, source=ev.source, detector=ev.detector or spec["detector"], started_at=started, ended_at=ended,
            confidence=ev.confidence, quality_score=ev.quality_score, severity=severity, is_technical=is_technical, model_version=ev.model_version, payload_json=ev.payload or None,
            # вес OpenProctorAI считает сервер по типу (и op_type для книги); значению клиента не доверяем (ADR-022)
            severity_score=openproctor.severity_for(ev.event_type, ev.payload, is_technical=is_technical),
            client_event_id=ev.client_event_id, sequence_no=ev.seq, client_received_offset_ms=offset_ms, created_at=now,
        ))
        accepted += 1
        max_seq = max(max_seq, ev.seq)
        metrics.events_total.labels(ev.event_type, ev.source).inc()
        if ev.event_type == "CAMERA_LOST":
            metrics.camera_lost_total.inc()
        if ev.event_type == "NETWORK_LOST":
            metrics.reconnects_total.inc()
    session.last_event_seq = max_seq
    db.add(session)
    await db.flush()
    created = await incident_service.process_session_incidents(db, session, now) if accepted else []
    result = await risk_service.evaluate_session(db, session, now) if accepted else None
    if session.status == SessionStatus.TEMP_OFFLINE:
        await session_runtime.process_heartbeat(db, session)
    return {
        "accepted": accepted, "duplicates": duplicates, "rejected": rejected, "acked_event_seq": session.last_event_seq, "server_time": now, "client_offset_ms": offset_ms,
        "incidents_created": len(created), "risk": {"score": result["score"], "level": result["level"], "technical_score": result["technical_score"]} if result else None,
    }


async def list_events(db: AsyncSession, session: ExamSession, *, event_type: str | None = None, is_technical: bool | None = None, since=None, until=None, limit: int = 500) -> list[ProctoringEvent]:  # noqa: ANN001
    stmt = select(ProctoringEvent).where(ProctoringEvent.session_id == session.id)
    if event_type:
        stmt = stmt.where(ProctoringEvent.event_type == event_type)
    if is_technical is not None:
        stmt = stmt.where(ProctoringEvent.is_technical.is_(is_technical))
    if since:
        stmt = stmt.where(ProctoringEvent.started_at >= since)
    if until:
        stmt = stmt.where(ProctoringEvent.started_at <= until)
    return list((await db.execute(stmt.order_by(ProctoringEvent.started_at.desc()).limit(limit))).scalars().all())
