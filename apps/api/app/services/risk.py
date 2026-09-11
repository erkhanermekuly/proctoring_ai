"""Серверный session risk (ТЗ §15): оценка по событиям сессии, snapshots, объяснимость, финализация."""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from risk_engine import RiskEngine, RiskEvent, RiskProfile, load_profile, profile_from_dict
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.states import IncidentStatus, SessionStatus
from ..core.time import epoch, from_epoch, iso, utcnow
from ..models.exam import ExamSession
from ..models.proctoring import Incident, ProctoringEvent, RiskSnapshot, SessionRisk
from ..ws.publish import publish_event

SNAPSHOT_MIN_INTERVAL_S = 2.0


def profile_for_session(session: ExamSession) -> RiskProfile:
    snap = session.ai_profile_snapshot
    if snap:
        try:
            return profile_from_dict(snap, disabled_signals=set(snap.get("disabled_signals") or []))
        except Exception:  # noqa: BLE001
            pass
    return load_profile("balanced")


def to_risk_events(rows: list[ProctoringEvent]) -> list[RiskEvent]:
    return [
        RiskEvent(id=r.id, event_type=r.event_type, started_at=epoch(r.started_at) or 0.0, ended_at=epoch(r.ended_at), confidence=r.confidence, quality=r.quality_score, severity=r.severity, source=r.source)
        for r in rows
    ]


async def rejected_incident_ids(db: AsyncSession, session_id: str) -> set[str]:
    rows = (await db.execute(select(Incident.id).where(Incident.session_id == session_id, Incident.status == IncidentStatus.REJECTED))).scalars().all()
    return set(rows)


async def window_events(db: AsyncSession, session: ExamSession, at: datetime, window_seconds: float, *, exclude_rejected: bool = True) -> list[ProctoringEvent]:
    lo = at - timedelta(seconds=window_seconds)
    stmt = select(ProctoringEvent).where(ProctoringEvent.session_id == session.id, ProctoringEvent.started_at <= at, (ProctoringEvent.ended_at.is_(None)) | (ProctoringEvent.ended_at >= lo))
    rows = list((await db.execute(stmt.order_by(ProctoringEvent.started_at))).scalars().all())
    if exclude_rejected:
        rej = await rejected_incident_ids(db, session.id)
        if rej:
            rows = [r for r in rows if r.incident_id not in rej]
    return rows


async def _last_snapshot(db: AsyncSession, session_id: str) -> RiskSnapshot | None:
    return (await db.execute(select(RiskSnapshot).where(RiskSnapshot.session_id == session_id, RiskSnapshot.source == "server").order_by(RiskSnapshot.at.desc()).limit(1))).scalars().first()


async def _incident_counts(db: AsyncSession, session_id: str) -> dict[str, int]:
    rows = (await db.execute(select(Incident.status, func.count()).where(Incident.session_id == session_id).group_by(Incident.status))).all()
    return {str(s.value if hasattr(s, "value") else s): int(c) for s, c in rows}


async def upsert_session_risk(db: AsyncSession, session: ExamSession, result: dict[str, Any], *, peak: float | None = None) -> SessionRisk:
    sr = (await db.execute(select(SessionRisk).where(SessionRisk.session_id == session.id))).scalar_one_or_none()
    if sr is None:
        sr = SessionRisk(session_id=session.id)
    counts = await _incident_counts(db, session.id)
    sr.score = float(result["score"])
    sr.peak_score = max(float(peak if peak is not None else sr.peak_score or 0.0), sr.score)
    sr.level = result["level"]
    sr.academic_score = float(result["academic_score"])
    sr.technical_score = float(result["technical_score"])
    sr.top_factors = result.get("top_factors") or [c for c in result.get("contributions", [])[:5] if c.get("contribution", 0) > 0]
    sr.incident_counts = counts
    sr.confirmed_incidents = counts.get("CONFIRMED", 0)
    sr.rejected_incidents = counts.get("REJECTED", 0)
    sr.profile_version = result.get("profile_version")
    sr.rule_version = result.get("rule_version")
    db.add(sr)
    session.risk_score = sr.score
    session.risk_level = sr.level
    session.technical_score = sr.technical_score
    db.add(session)
    await db.flush()
    return sr


async def evaluate_session(db: AsyncSession, session: ExamSession, at: datetime | None = None, *, persist: bool = True, publish: bool = True) -> dict[str, Any]:
    """Мгновенная оценка риска сессии (с EMA от предыдущего snapshot) + объяснение."""
    at = at or utcnow()
    profile = profile_for_session(session)
    engine = RiskEngine(profile)
    rows = await window_events(db, session, at, profile.window_seconds)
    last = await _last_snapshot(db, session.id)
    prev = last.score if last is not None else None
    dt = ((epoch(at) or 0.0) - (epoch(last.at) or 0.0)) if last is not None else None
    if dt is not None and dt >= profile.window_seconds:
        prev, dt = None, None  # давно не оценивали — сглаживание не переносим
    r = engine.evaluate(to_risk_events(rows), epoch(at) or 0.0, prev, dt=dt)
    result = r.to_dict()
    result["top_factors"] = r.top_factors(5)
    result["evaluated_at"] = iso(at)
    if persist:
        if last is None or (epoch(at) or 0) - (epoch(last.at) or 0) >= SNAPSHOT_MIN_INTERVAL_S:
            db.add(RiskSnapshot(session_id=session.id, at=at, score=r.smoothed_score, raw_score=r.raw_score, level=r.level, technical_score=r.technical_score, contributions=result["contributions"], interactions=result["interactions"], profile_version=r.profile_version, rule_version=r.rule_version, source="server"))
        await upsert_session_risk(db, session, result)
        if publish:
            await publish_event("risk.updated", {"score": round(r.smoothed_score, 4), "level": r.level, "academic_score": round(r.raw_score, 4), "technical_score": round(r.technical_score, 4), "top_factors": result["top_factors"], "profile_version": r.profile_version, "rule_version": r.rule_version}, session_id=session.id, exam_id=session.exam_id)
    return result


async def explain_session(db: AsyncSession, session: ExamSession) -> dict[str, Any]:
    """Объяснение risk score (без записи): для активной — сейчас, для завершённой — момент пика."""
    at = utcnow()
    reference = "now"
    if session.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED):
        peak = (await db.execute(select(RiskSnapshot).where(RiskSnapshot.session_id == session.id, RiskSnapshot.source == "server").order_by(RiskSnapshot.score.desc(), RiskSnapshot.at.desc()).limit(1))).scalars().first()
        if peak is not None:
            at = peak.at
            reference = "peak"
    result = await evaluate_session(db, session, at, persist=False)
    sr = (await db.execute(select(SessionRisk).where(SessionRisk.session_id == session.id))).scalar_one_or_none()
    rej = await rejected_incident_ids(db, session.id)
    result.update({"session_id": session.id, "session_status": session.status.value, "reference": reference, "risk": sr, "profile": profile_for_session(session).to_dict(), "excluded_incidents": len(rej)})
    return result


async def risk_timeline(db: AsyncSession, session: ExamSession, *, limit: int = 2000) -> list[RiskSnapshot]:
    return list((await db.execute(select(RiskSnapshot).where(RiskSnapshot.session_id == session.id, RiskSnapshot.source == "server").order_by(RiskSnapshot.at).limit(limit))).scalars().all())


async def finalize_session_risk(db: AsyncSession, session: ExamSession) -> SessionRisk | None:
    """Полный пересчёт по всей сессии при завершении (rolling window + EMA по timeline, шаг 5 с)."""
    if not session.started_at:
        return None
    end = session.completed_at or session.terminated_at or utcnow()
    profile = profile_for_session(session)
    engine = RiskEngine(profile)
    rows = list((await db.execute(select(ProctoringEvent).where(ProctoringEvent.session_id == session.id).order_by(ProctoringEvent.started_at))).scalars().all())
    rej = await rejected_incident_ids(db, session.id)
    rows = [r for r in rows if r.incident_id not in rej]
    events = to_risk_events(rows)
    start_e, end_e = epoch(session.started_at) or 0.0, epoch(end) or 0.0
    step = 5.0
    if end_e - start_e > 4 * 3600:
        step = 30.0
    timeline = engine.timeline(events, start_e, end_e, step=step)
    peak = max(timeline, key=lambda s: s.smoothed_score) if timeline else None
    final = timeline[-1] if timeline else None
    # прореженные snapshots для аналитики (не чаще раза в 30 с + пик)
    keep_every = max(1, int(30 / step))
    for i, snap in enumerate(timeline):
        if i % keep_every == 0 or snap is peak:
            db.add(RiskSnapshot(session_id=session.id, at=from_epoch(snap.at), score=snap.smoothed_score, raw_score=snap.raw_score, level=snap.level, technical_score=snap.technical_score, contributions=snap.top_factors, interactions=None, profile_version=profile.version, rule_version=profile.rule_version, source="final"))
    result = {
        "score": peak.smoothed_score if peak else 0.0, "level": profile.level_for(peak.smoothed_score) if peak else "low", "academic_score": peak.raw_score if peak else 0.0,
        "technical_score": max((s.technical_score for s in timeline), default=0.0), "top_factors": peak.top_factors if peak else [], "profile_version": profile.version, "rule_version": profile.rule_version,
    }
    _ = final
    sr = await upsert_session_risk(db, session, result, peak=result["score"])
    await publish_event("risk.updated", {"score": round(sr.score, 4), "level": sr.level, "academic_score": round(sr.academic_score, 4), "technical_score": round(sr.technical_score, 4), "top_factors": sr.top_factors, "profile_version": sr.profile_version, "rule_version": sr.rule_version, "final": True}, session_id=session.id, exam_id=session.exam_id)
    return sr


async def recompute_session_risk(db: AsyncSession, session_id: str) -> SessionRisk | None:
    session = (await db.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one_or_none()
    if session is None:
        return None
    if session.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED):
        return await finalize_session_risk(db, session)
    await evaluate_session(db, session)
    return (await db.execute(select(SessionRisk).where(SessionRisk.session_id == session.id))).scalar_one_or_none()


def preview(profile: str | dict[str, Any], events: list[dict[str, Any]], *, disabled_signals: set[str] | None = None, at: float | None = None, step: float = 5.0) -> dict[str, Any]:
    """Оценка произвольного набора событий по профилю (UI администратора, ТЗ §10)."""
    prof = load_profile(profile, disabled_signals=disabled_signals) if isinstance(profile, str) else profile_from_dict(profile, disabled_signals=disabled_signals)
    engine = RiskEngine(prof)
    evs = RiskEngine.events_from_dicts(events)
    if not evs:
        return {"profile": prof.to_dict(), "result": engine.evaluate([], at or 0.0).to_dict(), "incidents": [], "timeline": []}
    t_end = at if at is not None else max(e.end_or(e.started_at) for e in evs)
    t_start = min(e.started_at for e in evs)
    res = engine.evaluate(evs, t_end)
    return {
        "profile": prof.to_dict(), "result": res.to_dict(), "incidents": [g.to_dict() for g in engine.group_incidents(evs, now=t_end)],
        "timeline": [s.to_dict() for s in engine.timeline(evs, t_start, t_end, step=step)][:2000],
    }
