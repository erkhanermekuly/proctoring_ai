"""Runtime сессии: heartbeat, sensor status, offline/reconnect (ТЗ §23). Расширяется сервисом прокторинга."""

from __future__ import annotations

from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from ..core import metrics
from ..core.states import SessionStatus
from ..core.time import iso, utcnow
from ..models.exam import ExamSession
from ..ws.publish import publish_event


async def process_heartbeat(
    db: AsyncSession, session: ExamSession, *, seq: int = 0, last_event_seq: int | None = None, client_time: str | None = None
) -> dict[str, Any]:
    """Обновляет heartbeat; TEMP_OFFLINE → IN_PROGRESS при восстановлении связи (потеря сети — не нарушение)."""
    now = utcnow()
    previous = session.status
    session.last_heartbeat_at = now
    if session.status == SessionStatus.TEMP_OFFLINE:
        offline_for = int((now - session.offline_since).total_seconds()) if session.offline_since else 0
        session.offline_seconds_total += offline_for
        flags = dict(session.client_info or {})
        if flags.pop("offline_paused", False) and session.deadline_at:
            from datetime import timedelta

            session.deadline_at = session.deadline_at + timedelta(seconds=offline_for)  # offline policy = pause
            session.client_info = flags
        session.offline_since = None
        await _close_open_network_events(db, session)
        session.status = SessionStatus.IN_PROGRESS
        session.reconnect_count += 1
        metrics.reconnects_total.inc()
        await publish_event(
            "session.status",
            {"status": session.status.value, "previous_status": previous.value, "reason": "reconnected", "deadline_at": iso(session.deadline_at), "server_time": iso(now)},
            session_id=session.id, exam_id=session.exam_id,
        )
    db.add(session)
    await db.flush()
    if session.status == SessionStatus.IN_PROGRESS and (session.risk_score > 0 or session.last_event_seq > 0):
        try:
            from .risk import evaluate_session

            await evaluate_session(db, session, now, publish=False)
        except Exception:  # noqa: BLE001
            pass
    remaining = None
    if session.deadline_at:
        remaining = max(0, int((session.deadline_at - now).total_seconds()))
    return {
        "server_time": iso(now),
        "acked_event_seq": session.last_event_seq,
        "seq": seq,
        "status": session.status.value,
        "deadline_at": iso(session.deadline_at),
        "remaining_seconds": remaining,
        "client_time": client_time,
    }


SENSOR_KEYS = ("camera", "mic", "screen_share", "network", "fullscreen", "ai_backend", "ai_fps", "ai_fallback", "quality")


async def update_sensor_status(db: AsyncSession, session: ExamSession, data: dict[str, Any]) -> dict[str, Any]:
    status = {k: data.get(k) for k in SENSOR_KEYS if k in data}
    status["updated_at"] = iso(utcnow())
    prev = session.sensor_status or {}
    if data.get("ai_fallback") and not prev.get("ai_fallback"):
        metrics.client_ai_fallback_total.inc()
    session.sensor_status = {**prev, **status}
    db.add(session)
    await db.flush()
    return session.sensor_status


# --------------------------------------------------------------- offline / watchdogs (ТЗ §23)
async def mark_offline(db: AsyncSession, session: ExamSession, *, reason: str = "heartbeat_timeout") -> ExamSession:
    """IN_PROGRESS → TEMP_OFFLINE. Потеря сети — техническое событие, не нарушение."""
    from ..models.proctoring import ProctoringEvent

    if session.status != SessionStatus.IN_PROGRESS:
        return session
    now = utcnow()
    previous = session.status
    session.status = SessionStatus.TEMP_OFFLINE
    session.offline_since = now
    db.add(session)
    db.add(ProctoringEvent(
        organization_id=session.organization_id, session_id=session.id, event_type="NETWORK_LOST", source="server", detector="sensor_guard", started_at=session.last_heartbeat_at or now, ended_at=None,
        confidence=1.0, quality_score=1.0, severity="low", severity_score=0, is_technical=True, payload_json={"reason": reason}, client_event_id=f"server-offline-{int(now.timestamp())}", sequence_no=session.last_event_seq,  # техническое: вес 0 (ТЗ §23)
    ))
    await db.flush()
    await publish_event("session.status", {"status": session.status.value, "previous_status": previous.value, "reason": reason, "deadline_at": iso(session.deadline_at), "server_time": iso(now)}, session_id=session.id, exam_id=session.exam_id)
    return session


async def _close_open_network_events(db: AsyncSession, session: ExamSession) -> None:
    from sqlalchemy import select

    from ..models.proctoring import ProctoringEvent

    now = utcnow()
    rows = (await db.execute(select(ProctoringEvent).where(ProctoringEvent.session_id == session.id, ProctoringEvent.event_type == "NETWORK_LOST", ProctoringEvent.source == "server", ProctoringEvent.ended_at.is_(None)))).scalars().all()
    for r in rows:
        r.ended_at = now
        db.add(r)


async def offline_watchdog(db: AsyncSession, *, now=None) -> dict[str, int]:  # noqa: ANN001
    """Переводит «молчащие» сессии в TEMP_OFFLINE и применяет offline policy экзамена по истечении grace (ТЗ §23)."""
    from datetime import timedelta

    from sqlalchemy import select

    from ..core.config import settings
    from ..models.exam import Exam
    from . import sessions as session_service

    now = now or utcnow()
    stats = {"marked_offline": 0, "paused": 0, "terminated": 0, "continued": 0}
    threshold = now - timedelta(seconds=settings.heartbeat_offline_after_seconds)
    stale = (await db.execute(select(ExamSession).where(ExamSession.status == SessionStatus.IN_PROGRESS, ExamSession.last_heartbeat_at.is_not(None), ExamSession.last_heartbeat_at < threshold))).scalars().all()
    for s in stale:
        await mark_offline(db, s)
        stats["marked_offline"] += 1
    offline = (await db.execute(select(ExamSession, Exam).join(Exam, Exam.id == ExamSession.exam_id).where(ExamSession.status == SessionStatus.TEMP_OFFLINE))).all()
    for s, exam in offline:
        if not s.offline_since or (now - s.offline_since).total_seconds() < exam.offline_grace_seconds:
            continue
        policy = exam.offline_policy.value
        if policy == "terminate":
            await session_service.terminate_session(db, s, actor_id=None, reason="offline_policy_terminate")
            stats["terminated"] += 1
        elif policy == "pause":
            # таймер приостанавливается: дедлайн сдвигается на длительность offline при возвращении (см. process_heartbeat)
            flags = dict(s.client_info or {})
            if not flags.get("offline_paused"):
                flags["offline_paused"] = True
                s.client_info = flags
                db.add(s)
                stats["paused"] += 1
        else:
            stats["continued"] += 1
    await db.flush()
    return stats


async def deadline_watchdog(db: AsyncSession, *, now=None) -> int:  # noqa: ANN001
    """Автоматическая отправка при истечении серверного дедлайна (ТЗ §23: таймер основан на server deadline)."""
    from datetime import timedelta

    from sqlalchemy import select

    from . import sessions as session_service

    now = now or utcnow()
    rows = (await db.execute(select(ExamSession).where(ExamSession.status.in_([SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE]), ExamSession.deadline_at.is_not(None), ExamSession.deadline_at < now - timedelta(seconds=15)))).scalars().all()
    n = 0
    for s in rows:
        await session_service.submit_session(db, s, actor_id=None, reason="deadline", auto=True)
        n += 1
    return n
