"""Консоль проктора (ТЗ §9, §18 GET /proctor/live): очередь по risk score, карточка студента, сообщения, terminate."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.config import settings
from ..core.errors import NotFound, ValidationFailed
from ..core.states import ExamStatus, IncidentStatus, SessionStatus
from ..core.time import iso, utcnow
from ..models.auth import User
from ..models.exam import Exam, ExamAssignment, ExamSession, IdentityCheck
from ..models.proctoring import Incident, MediaFile, ProctoringEvent, SessionMessage, SessionRisk
from ..ws.publish import publish_event
from . import sessions as session_service

# Нейтральные шаблоны предупреждений (ТЗ §27) — ключи локализуются на клиенте
MESSAGE_TEMPLATES: dict[str, dict[str, str]] = {
    "face_not_visible": {"ru": "Пожалуйста, убедитесь, что ваше лицо полностью видно в камере.", "kk": "Бетіңіз камерада толық көрініп тұрғанына көз жеткізіңіз.", "en": "Please make sure your face is fully visible to the camera."},
    "return_to_exam": {"ru": "Пожалуйста, вернитесь на вкладку экзамена и оставайтесь в полноэкранном режиме.", "kk": "Емтихан қойындысына оралып, толық экран режимінде қалыңыз.", "en": "Please return to the exam tab and stay in fullscreen mode."},
    "remove_objects": {"ru": "Пожалуйста, уберите посторонние предметы из зоны видимости камеры.", "kk": "Камера көрінісінен бөгде заттарды алып тастаңыз.", "en": "Please remove unrelated objects from the camera view."},
    "silence": {"ru": "Пожалуйста, соблюдайте тишину во время экзамена.", "kk": "Емтихан кезінде тыныштық сақтаңыз.", "en": "Please keep silence during the exam."},
    "screen_share": {"ru": "Пожалуйста, возобновите демонстрацию экрана.", "kk": "Экранды көрсетуді қайта бастаңыз.", "en": "Please resume screen sharing."},
    "check_connection": {"ru": "Мы заметили проблемы со связью. Ваши ответы сохранены.", "kk": "Байланыс мәселелері байқалды. Жауаптарыңыз сақталды.", "en": "We noticed connection issues. Your answers are saved."},
}

ACTIVE = (SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE)


async def _proctor_exam_filter(db: AsyncSession, user: CurrentUser):  # noqa: ANN202
    stmt = select(Exam).where(Exam.organization_id == user.organization_id, Exam.status == ExamStatus.PUBLISHED)
    if user.is_admin() or "committee" in user.roles:
        return stmt
    from sqlalchemy import String, cast

    pids = cast(ExamAssignment.proctor_ids, String)
    assigned_to_me = select(ExamAssignment.exam_id).where(ExamAssignment.is_active.is_(True), pids.ilike(f'%"{user.id}"%'))
    # экзамены с явно назначенными прокторами видят только они; без назначений — любой проктор организации
    with_proctors = select(ExamAssignment.exam_id).where(ExamAssignment.is_active.is_(True), ExamAssignment.proctor_ids.is_not(None), pids.not_in(["[]", "null"]))
    return stmt.where(or_(Exam.owner_id == user.id, Exam.id.in_(assigned_to_me), Exam.id.not_in(with_proctors)))


async def list_exams(db: AsyncSession, user: CurrentUser) -> list[dict[str, Any]]:
    exams = (await db.execute((await _proctor_exam_filter(db, user)).order_by(Exam.created_at.desc()))).scalars().all()
    out = []
    for e in exams:
        counts = dict((await db.execute(select(ExamSession.status, func.count()).where(ExamSession.exam_id == e.id).group_by(ExamSession.status))).all())
        high = (await db.execute(select(func.count()).select_from(ExamSession).where(ExamSession.exam_id == e.id, ExamSession.status.in_(ACTIVE), ExamSession.risk_level == "high"))).scalar_one()
        open_inc = (await db.execute(select(func.count()).select_from(Incident).where(Incident.exam_id == e.id, Incident.status.in_([IncidentStatus.NEW, IncidentStatus.AUTO_GROUPED, IncidentStatus.NEEDS_REVIEW])))).scalar_one()
        privacy = {}
        out.append({
            "id": e.id, "title": e.title, "status": e.status.value, "proctoring_mode": e.proctoring_mode.value, "window_start": e.window_start, "window_end": e.window_end, "duration_minutes": e.duration_minutes, "owner_id": e.owner_id, "course_id": e.course_id,
            "sessions_total": sum(int(v) for v in counts.values()), "sessions_active": int(counts.get(SessionStatus.IN_PROGRESS, 0)), "sessions_offline": int(counts.get(SessionStatus.TEMP_OFFLINE, 0)), "sessions_completed": int(counts.get(SessionStatus.COMPLETED, 0)),
            "high_risk": int(high), "open_incidents": int(open_inc), "live_video_allowed": bool(privacy.get("live_video_allowed", e.proctoring_mode.value in ("MANUAL", "HYBRID"))), "screen_monitoring": bool(privacy.get("screen_monitoring", e.proctoring_mode.value in ("MANUAL", "HYBRID"))),
        })
    return out


async def _participant(db: AsyncSession, s: ExamSession, u: User) -> dict[str, Any]:
    sr = (await db.execute(select(SessionRisk).where(SessionRisk.session_id == s.id))).scalar_one_or_none()
    counts = {str(k.value if hasattr(k, "value") else k): int(v) for k, v in (await db.execute(select(Incident.status, func.count()).where(Incident.session_id == s.id).group_by(Incident.status))).all()}
    last = (await db.execute(select(ProctoringEvent).where(ProctoringEvent.session_id == s.id).order_by(ProctoringEvent.started_at.desc()).limit(5))).scalars().all()
    privacy = (s.policy_snapshot or {}).get("privacy") or {}
    offline = s.status == SessionStatus.TEMP_OFFLINE or bool(s.last_heartbeat_at and s.status == SessionStatus.IN_PROGRESS and utcnow() - s.last_heartbeat_at > timedelta(seconds=settings.heartbeat_offline_after_seconds))
    return {
        "session_id": s.id, "exam_id": s.exam_id, "user": {"id": u.id, "full_name": u.full_name, "student_id": u.student_id}, "status": s.status.value, "identity_status": s.identity_status.value, "proctoring_mode": s.proctoring_mode.value,
        "started_at": s.started_at, "deadline_at": s.deadline_at, "sensor_status": s.sensor_status,
        "risk": {"score": sr.score if sr else s.risk_score, "level": sr.level if sr else s.risk_level, "academic_score": sr.academic_score if sr else 0.0, "technical_score": sr.technical_score if sr else s.technical_score, "top_factors": (sr.top_factors if sr else None) or []},
        "incident_counts": counts, "last_events": [{"id": e.id, "event_type": e.event_type, "severity": e.severity, "is_technical": e.is_technical, "started_at": e.started_at, "ended_at": e.ended_at, "incident_id": e.incident_id} for e in last],
        "last_heartbeat_at": s.last_heartbeat_at, "offline": offline, "offline_since": s.offline_since, "reconnect_count": s.reconnect_count,
        "live_video_allowed": bool(privacy.get("live_video_allowed", False)), "screen_monitoring": bool(privacy.get("screen_monitoring", False)), "ai_fallback": bool((s.sensor_status or {}).get("ai_fallback")),
    }


async def live(db: AsyncSession, user: CurrentUser, exam_id: str, *, status: str | None = None, min_level: str | None = None, event_type: str | None = None, include_completed: bool = False) -> dict[str, Any]:
    exam = (await db.execute((await _proctor_exam_filter(db, user)).where(Exam.id == exam_id))).scalar_one_or_none()
    if exam is None:
        raise NotFound("Экзамен не найден или не назначен проктору")
    stmt = select(ExamSession, User).join(User, User.id == ExamSession.user_id).where(ExamSession.exam_id == exam_id)
    if status:
        stmt = stmt.where(ExamSession.status == status)
    elif not include_completed:
        # По умолчанию в живой очереди только те, кто сейчас сдаёт: IN_PROGRESS и TEMP_OFFLINE.
        # Назначенные, но не начавшие (CREATED / SYSTEM_CHECK / IDENTITY_CHECK / READY) наблюдения не требуют
        # и раньше забивали список; их по-прежнему видно по явному фильтру статуса.
        stmt = stmt.where(ExamSession.status.in_(ACTIVE))
    if min_level:
        levels = {"low": ["low", "medium", "high"], "medium": ["medium", "high"], "high": ["high"]}[min_level]
        stmt = stmt.where(ExamSession.risk_level.in_(levels))
    if event_type:
        stmt = stmt.where(ExamSession.id.in_(select(ProctoringEvent.session_id).where(ProctoringEvent.event_type == event_type)))
    rows = (await db.execute(stmt)).all()
    participants = [await _participant(db, s, u) for s, u in rows]
    participants.sort(key=lambda p: (-max(p["risk"]["score"], p["risk"]["academic_score"]), -p["incident_counts"].get("NEEDS_REVIEW", 0), p["status"] != "IN_PROGRESS", p["user"]["full_name"]))
    return {"exam_id": exam_id, "server_time": utcnow(), "total": len(participants), "participants": participants}


async def session_card(db: AsyncSession, user: CurrentUser, session_id: str) -> dict[str, Any]:
    session = await session_service.get_session_for_user(db, session_id, user)
    u = (await db.execute(select(User).where(User.id == session.user_id))).scalar_one()
    exam = (await db.execute(select(Exam).where(Exam.id == session.exam_id))).scalar_one()
    sr = (await db.execute(select(SessionRisk).where(SessionRisk.session_id == session.id))).scalar_one_or_none()
    incidents = (await db.execute(select(Incident).where(Incident.session_id == session.id).order_by(Incident.started_at.desc()))).scalars().all()
    messages = (await db.execute(select(SessionMessage).where(SessionMessage.session_id == session.id).order_by(SessionMessage.created_at))).scalars().all()
    checks = (await db.execute(select(IdentityCheck).where(IdentityCheck.session_id == session.id).order_by(IdentityCheck.created_at))).scalars().all()
    media_count = (await db.execute(select(func.count()).select_from(MediaFile).where(MediaFile.session_id == session.id, MediaFile.deleted_at.is_(None)))).scalar_one()
    return {
        "participant": await _participant(db, session, u), "exam": {"id": exam.id, "title": exam.title, "proctoring_mode": exam.proctoring_mode.value, "duration_minutes": exam.duration_minutes, "allowed_materials": exam.allowed_materials, "rules_text": exam.rules_text},
        "risk": sr, "incidents": incidents, "messages": messages,
        "identity_checks": [{"id": c.id, "check_type": c.check_type, "result": c.result, "confidence": c.confidence, "quality_score": c.quality_score, "created_at": iso(c.created_at)} for c in checks],
        "media_count": int(media_count), "server_time": utcnow(),
        # AI-вердикт OpenProctorAI и решение человека (ADR-022)
        "verdict": {"verdict": session.verdict, "verdict_override": session.verdict_override, "override_reason": session.override_reason, "override_at": session.override_at, "ai_summary": session.ai_summary},
    }


async def send_message(db: AsyncSession, user: CurrentUser, session: ExamSession, *, kind: str, text: str | None, template: str | None, locale: str | None) -> SessionMessage:
    if template:
        tpl = MESSAGE_TEMPLATES.get(template)
        if tpl is None:
            raise ValidationFailed("Неизвестный шаблон сообщения", details={"templates": sorted(MESSAGE_TEMPLATES)})
        student = (await db.execute(select(User.locale).where(User.id == session.user_id))).scalar_one_or_none()
        loc = locale or student or "ru"
        text = tpl.get(loc) or tpl["ru"]
        locale = loc
    if not text:
        raise ValidationFailed("Укажите text или template")
    msg = SessionMessage(session_id=session.id, sender_id=user.id, sender_role=user.primary_role, kind=kind, text=text, locale=locale)
    db.add(msg)
    await db.flush()
    await publish_event("proctor.message", {"message_id": msg.id, "kind": kind, "text": text, "locale": locale, "sender_role": user.primary_role, "template": template}, session_id=session.id, exam_id=session.exam_id)
    msg.delivered_at = utcnow()
    db.add(msg)
    await write_audit(db, action="proctor.message", object_type="exam_session", object_id=session.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id, new_values={"kind": kind, "template": template, "text": text[:200]}, ip=user.ip)
    return msg


async def list_messages(db: AsyncSession, session: ExamSession) -> list[SessionMessage]:
    return list((await db.execute(select(SessionMessage).where(SessionMessage.session_id == session.id).order_by(SessionMessage.created_at))).scalars().all())


async def mark_read(db: AsyncSession, session: ExamSession, message_id: str) -> None:
    msg = (await db.execute(select(SessionMessage).where(SessionMessage.id == message_id, SessionMessage.session_id == session.id))).scalar_one_or_none()
    if msg and msg.read_at is None:
        msg.read_at = utcnow()
        db.add(msg)
