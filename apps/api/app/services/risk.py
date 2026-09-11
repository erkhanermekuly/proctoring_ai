"""Серверный session risk: формула OpenProctorAI count/severity (ADR-022, вместо R(t) ТЗ §15), snapshots, объяснимость, финализация.

score = max(min(100, n·20), min(100, Σseverity·5)) / 100 — накопительно за всю сессию (без окна и EMA), по academic
событиям без исключённых инцидентов (отклонённых проктором/комиссией и отменённых принятой апелляцией). Технические
события в academic risk не входят (ТЗ §23): technical_score = min(1, n_tech·0.2) — тот же count-член формулы.
Пакет risk_engine по-прежнему используется для группировки событий в инциденты (services/incidents.py).
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from risk_engine import RiskEngine, RiskEvent, RiskProfile, load_profile, profile_from_dict
from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..core.states import IncidentStatus, SessionStatus, event_index
from ..core.time import epoch, from_epoch, iso, utcnow
from ..models.exam import ExamSession
from ..models.proctoring import Incident, ProctoringEvent, RiskSnapshot, SessionRisk
from ..ws.publish import publish_event
from . import openproctor as op

SNAPSHOT_MIN_INTERVAL_S = 2.0
MAX_TIMELINE_POINTS = 2000
TOP_FACTORS = 10


def profile_for_session(session: ExamSession) -> RiskProfile:
    """AI-профиль из snapshot сессии — теперь только для группировки инцидентов (merge gap, эскалация severity)."""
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


def formula_profile(session: ExamSession | None = None) -> dict[str, Any]:
    """Описание формулы вместо профиля R(t) (поле profile в объяснении и preview)."""
    return {
        "id": "openproctor", "version": op.RISK_PROFILE_VERSION, "rule_version": op.RULE_VERSION, "name": "OpenProctorAI: количество и severity нарушений",
        "formula": "score = max(min(100, n·20), min(100, Σseverity·5)) / 100", "levels": {"medium": op.LEVEL_MEDIUM, "high": op.LEVEL_HIGH},
        "severity": dict(op.SEVERITY_BY_EVENT), "default_severity": op.DEFAULT_SEVERITY, "object_detected_severity": op.OBJECT_DETECTED_SEVERITY,
        "disabled_signals": sorted(_disabled_signals(session)) if session is not None else [], "ai_profile_version": session.ai_profile_version if session is not None else None,
    }


def _disabled_signals(session: ExamSession) -> set[str]:
    """Сигналы, отключённые accommodations/политикой (ТЗ §27) — их события не входят в риск и вердикт."""
    return set((session.ai_profile_snapshot or {}).get("disabled_signals") or [])


def _signal(event_type: str) -> str | None:
    return event_index().get(event_type, {}).get("signal")


def severity_of(row: ProctoringEvent) -> int:
    """severity_score события; для строк до миграции (NULL) — вычисляется по той же таблице."""
    if row.severity_score is not None:
        return int(row.severity_score)
    return op.severity_for(row.event_type, row.payload_json, is_technical=row.is_technical)


def scored(rows: list[ProctoringEvent]) -> list[op.ScoredEvent]:
    return [op.ScoredEvent(event_type=r.event_type, severity_score=severity_of(r), signal=_signal(r.event_type), event_id=r.id) for r in rows]


async def rejected_incident_ids(db: AsyncSession, session_id: str) -> set[str]:
    """Инциденты, исключённые из риска и вердикта: статус REJECTED или последнее решение REJECTED.

    last_decision покрывает закрытые (RESOLVED) после отклонения, апеллированные после отклонения и отменённые
    принятой апелляцией (appeals.decide ставит last_decision=REJECTED при ACCEPTED).
    """
    rows = (await db.execute(select(Incident.id).where(Incident.session_id == session_id, or_(Incident.status == IncidentStatus.REJECTED, Incident.last_decision == IncidentStatus.REJECTED.value)))).scalars().all()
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


async def counted_events(db: AsyncSession, session: ExamSession, at: datetime | None = None) -> tuple[list[ProctoringEvent], list[ProctoringEvent], int]:
    """События, входящие в формулу: (academic, technical, число исключённых инцидентов). at=None — вся сессия."""
    stmt = select(ProctoringEvent).where(ProctoringEvent.session_id == session.id)
    if at is not None:
        stmt = stmt.where(ProctoringEvent.started_at <= at)
    rows = list((await db.execute(stmt.order_by(ProctoringEvent.started_at, ProctoringEvent.created_at))).scalars().all())
    rej = await rejected_incident_ids(db, session.id)
    disabled = _disabled_signals(session)
    rows = [r for r in rows if r.incident_id not in rej and _signal(r.event_type) not in disabled]
    return [r for r in rows if not r.is_technical], [r for r in rows if r.is_technical], len(rej)


def _factor_out(f: dict[str, Any], *, with_ids: bool = True) -> dict[str, Any]:
    """Фактор по типу события в форме RiskFactor (signal/s/q/w/contribution) + счётчики OpenProctorAI."""
    out = {"signal": f["signal"], "s": float(f["count"]), "q": 1.0, "w": round(f["severity_sum"] / f["count"], 6) if f["count"] else 0.0, "contribution": f["contribution"], "event_type": f["event_type"], "count": f["count"], "severity_sum": f["severity_sum"]}
    if with_ids:
        out["event_ids"] = list(f.get("event_ids") or [])
    return out


def top_factors(b: op.RiskBreakdown) -> list[dict[str, Any]]:
    """top_factors = счётчики по типам (type_counts), по убыванию severity_sum, затем count."""
    return [{"signal": f["signal"], "event_type": f["event_type"], "count": f["count"], "severity_sum": f["severity_sum"], "contribution": f["contribution"]} for f in b.factors[:TOP_FACTORS]]


def build_result(academic: list[op.ScoredEvent], technical: list[op.ScoredEvent], at: datetime | None) -> dict[str, Any]:
    """Результат в форме, совместимой с прежним RiskResult.to_dict() (поля без смысла — нейтральные значения)."""
    a = op.evaluate(academic)
    t = op.evaluate(technical)
    tech_score = min(1.0, t.n * op.COUNT_WEIGHT / 100.0)
    tech_factors = [{**_factor_out(f), "contribution": round(tech_score * f["count"] / t.n, 6) if t.n else 0.0} for f in t.factors]
    return {
        "at": epoch(at) if at else None, "evaluated_at": iso(at or utcnow()), "score": a.score, "raw_score": a.score, "smoothed_score": a.score, "level": a.level, "academic_score": a.score, "technical_score": tech_score,
        "contributions": [_factor_out(f) for f in a.factors], "interactions": [], "technical": tech_factors, "unconfirmed": [], "top_factors": top_factors(a),
        "n": a.n, "total_severity": a.total_severity, "profile_version": op.RISK_PROFILE_VERSION, "rule_version": op.RULE_VERSION, "evidence_trigger": a.n > 0,
    }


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
    sr.top_factors = result.get("top_factors") or []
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


async def _publish(session: ExamSession, result: dict[str, Any], *, final: bool = False) -> None:
    # только канал экзамена (консоль проктора): студент не видит риск (ТЗ §4, §27)
    data = {"score": round(result["score"], 4), "level": result["level"], "academic_score": round(result["academic_score"], 4), "technical_score": round(result["technical_score"], 4), "top_factors": result["top_factors"], "profile_version": result["profile_version"], "rule_version": result["rule_version"]}
    if final:
        data["final"] = True
    await publish_event("risk.updated", data, session_id=session.id, exam_id=session.exam_id, to_session=False)


async def _evaluate(db: AsyncSession, session: ExamSession, at: datetime | None) -> tuple[dict[str, Any], int]:
    """Все события сессии (накопительно; события с часами клиента «впереди» до MAX_FUTURE_S тоже учитываются), at — момент оценки."""
    academic, technical, excluded = await counted_events(db, session, None)
    return build_result(scored(academic), scored(technical), at), excluded


async def evaluate_session(db: AsyncSession, session: ExamSession, at: datetime | None = None, *, persist: bool = True, publish: bool = True) -> dict[str, Any]:
    """Текущая оценка риска сессии (накопительно за всю сессию, без окна) + объяснение; snapshot с меткой at."""
    at = at or utcnow()
    result, _ = await _evaluate(db, session, at)
    if persist:
        last = await _last_snapshot(db, session.id)
        values = {"score": result["score"], "raw_score": result["raw_score"], "level": result["level"], "technical_score": result["technical_score"], "contributions": result["top_factors"], "interactions": None, "profile_version": result["profile_version"], "rule_version": result["rule_version"]}
        if last is None or (epoch(at) or 0) - (epoch(last.at) or 0) >= SNAPSHOT_MIN_INTERVAL_S:
            db.add(RiskSnapshot(session_id=session.id, at=at, source="server", **values))
        else:
            # чаще раза в 2 с не пишем — обновляем последнюю точку, чтобы timeline не отставал от итога
            for k, v in values.items():
                setattr(last, k, v)
            last.at = max(last.at, at)
            db.add(last)
        await upsert_session_risk(db, session, result)
        if publish:
            await _publish(session, result)
    return result


def _finished(session: ExamSession) -> bool:
    return session.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED)


async def explain_session(db: AsyncSession, session: ExamSession) -> dict[str, Any]:
    """Объяснение risk score (без записи): для активной — сейчас, для завершённой — итог (накопительный риск не убывает, итог = пик)."""
    finished = _finished(session)
    result, excluded = await _evaluate(db, session, utcnow())
    if finished:
        result["evaluated_at"] = iso(session.completed_at or session.terminated_at or utcnow())
    sr = (await db.execute(select(SessionRisk).where(SessionRisk.session_id == session.id))).scalar_one_or_none()
    result.update({"session_id": session.id, "session_status": session.status.value, "reference": "peak" if finished else "now", "risk": sr, "profile": formula_profile(session), "excluded_incidents": excluded})
    return result


async def risk_timeline(db: AsyncSession, session: ExamSession, *, limit: int = MAX_TIMELINE_POINTS) -> list[RiskSnapshot]:
    """Для завершённой сессии — пересчитанный timeline (source=final, учитывает review/апелляции), иначе live-snapshots."""
    if _finished(session):
        final = list((await db.execute(select(RiskSnapshot).where(RiskSnapshot.session_id == session.id, RiskSnapshot.source == "final").order_by(RiskSnapshot.at).limit(limit))).scalars().all())
        if final:
            return final
    return list((await db.execute(select(RiskSnapshot).where(RiskSnapshot.session_id == session.id, RiskSnapshot.source == "server").order_by(RiskSnapshot.at).limit(limit))).scalars().all())


def _timeline_points(academic: list[ProctoringEvent], technical: list[ProctoringEvent], start: float, end: float) -> list[dict[str, Any]]:
    """Накопительная формула в момент каждого события: academic и technical ведутся раздельно."""
    marks: list[tuple[float, str, op.ScoredEvent]] = [(epoch(r.started_at) or start, "a", e) for r, e in zip(academic, scored(academic), strict=True)]
    marks += [(epoch(r.started_at) or start, "t", e) for r, e in zip(technical, scored(technical), strict=True)]
    marks.sort(key=lambda x: x[0])
    a_tl = iter(op.cumulative_timeline([(t, e) for t, k, e in marks if k == "a"]))
    t_tl = iter(op.cumulative_timeline([(t, e) for t, k, e in marks if k == "t"]))
    a_cur: op.RiskBreakdown | None = None
    tech = 0.0
    points = [{"at": start, "score": 0.0, "level": "low", "technical_score": 0.0, "top_factors": []}]
    for t, kind, _e in marks:
        if kind == "a":
            _, a_cur = next(a_tl)
        else:
            _, t_cur = next(t_tl)
            tech = min(1.0, t_cur.n * op.COUNT_WEIGHT / 100.0)
        score = a_cur.score if a_cur else 0.0
        points.append({"at": max(start, t), "score": score, "level": op.risk_level(score), "technical_score": tech, "top_factors": top_factors(a_cur) if a_cur else []})
    points.append({**points[-1], "at": max(end, points[-1]["at"])})
    if len(points) > MAX_TIMELINE_POINTS:  # прореживание: первая, каждая k-я и последняя точки
        k = len(points) // MAX_TIMELINE_POINTS + 1
        points = [p for i, p in enumerate(points) if i % k == 0 or i == len(points) - 1]
    return points


async def finalize_session_risk(db: AsyncSession, session: ExamSession) -> SessionRisk | None:
    """Полный пересчёт при завершении и после review/апелляции: итог + timeline (source=final) без исключённых инцидентов."""
    if not session.started_at:
        return None
    end = session.completed_at or session.terminated_at or utcnow()
    academic, technical, _ = await counted_events(db, session, None)
    result = build_result(scored(academic), scored(technical), end)
    await db.execute(delete(RiskSnapshot).where(RiskSnapshot.session_id == session.id, RiskSnapshot.source == "final"))
    start_e, end_e = epoch(session.started_at) or 0.0, epoch(end) or 0.0
    for p in _timeline_points(academic, technical, start_e, end_e):
        db.add(RiskSnapshot(session_id=session.id, at=from_epoch(p["at"]), score=p["score"], raw_score=p["score"], level=p["level"], technical_score=p["technical_score"], contributions=p["top_factors"], interactions=None, profile_version=op.RISK_PROFILE_VERSION, rule_version=op.RULE_VERSION, source="final"))
    sr = await upsert_session_risk(db, session, result, peak=result["score"])
    await _publish(session, result, final=True)
    return sr


async def recompute_session_risk(db: AsyncSession, session_id: str) -> SessionRisk | None:
    session = (await db.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one_or_none()
    if session is None:
        return None
    if _finished(session):
        return await finalize_session_risk(db, session)
    await evaluate_session(db, session)
    return (await db.execute(select(SessionRisk).where(SessionRisk.session_id == session.id))).scalar_one_or_none()


def instant_profile(profile: RiskProfile) -> RiskProfile:
    """Профиль группировки без temporal confirmation и порога качества: каждое (мгновенное) событие OpenProctorAI
    сразу создаёт или дополняет инцидент NEEDS_REVIEW (ADR-022). Merge gap и эскалация severity — из профиля."""
    from dataclasses import replace

    return replace(profile, confirmation_multiplier=0.0, min_quality=0.0)


def preview(profile: str | dict[str, Any], events: list[dict[str, Any]], *, disabled_signals: set[str] | None = None, at: float | None = None, step: float = 5.0) -> dict[str, Any]:
    """Оценка произвольного набора событий по формуле OpenProctorAI (UI администратора). Профиль задаёт только группировку инцидентов."""
    _ = step  # шаг сетки не нужен: timeline — точки в моменты событий
    prof = load_profile(profile, disabled_signals=disabled_signals) if isinstance(profile, str) else profile_from_dict(profile, disabled_signals=disabled_signals)
    engine = RiskEngine(instant_profile(prof))
    evs = [e for e in RiskEngine.events_from_dicts(events) if e.signal not in set(disabled_signals or set()) | set(prof.disabled_signals)]
    t_end = at if at is not None else (max(e.end_or(e.started_at) for e in evs) if evs else 0.0)
    evs = [e for e in evs if e.started_at <= t_end]

    def _scored(e: RiskEvent) -> op.ScoredEvent:
        return op.ScoredEvent(event_type=e.event_type, severity_score=op.severity_for(e.event_type, None, is_technical=e.category == "technical"), signal=e.signal, event_id=e.id)

    academic = [_scored(e) for e in evs if e.category != "technical"]
    technical = [_scored(e) for e in evs if e.category == "technical"]
    result = build_result(academic, technical, from_epoch(t_end) if evs else None)
    result["at"] = t_end
    timeline = [{"at": t, "score": b.score, "raw_score": b.score, "level": b.level, "top_factors": top_factors(b)} for t, b in op.cumulative_timeline([(e.started_at, _scored(e)) for e in evs if e.category != "technical"])]
    return {"profile": {**prof.to_dict(), "risk_formula": formula_profile()}, "result": result, "incidents": [g.to_dict() for g in engine.group_incidents(evs, now=t_end)] if evs else [], "timeline": timeline[:MAX_TIMELINE_POINTS]}
