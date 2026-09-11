"""Сессии экзамена: lifecycle §35, autosave §11/§23, submit, результаты, административные процедуры."""

from __future__ import annotations

import time
from datetime import timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from ..api.deps import CurrentUser
from ..core import metrics
from ..core.audit import write_audit
from ..core.config import settings
from ..core.errors import Conflict, Forbidden, InvalidTransition, NotFound, ValidationFailed
from ..core.logging import get_logger
from ..core.rbac import Perm
from ..core.states import ExamStatus, SessionStatus, assert_transition
from ..core.time import iso, utcnow
from ..models.admin import AIModel, AIModelVersion, AIProfile, ConsentRecord, ProctoringPolicy, SystemSetting
from ..models.exam import (
    AnswerRevision,
    Exam,
    ExamSession,
    GradingStatus,
    IdentityStatus,
    Question,
    QuestionType,
    ResultsVisibility,
    StudentAnswer,
)
from ..schemas.sessions import AnswerBatchIn, AnswerIn, ConsentIn, SystemCheckIn
from ..ws.publish import publish_event
from . import exams as exam_service
from . import grading, randomization, reference_photo
from . import policies as policy_service
from . import verdict as verdict_service

STAFF_READ = (Perm.SESSIONS_READ, Perm.RESULTS_READ, Perm.PROCTOR_LIVE, Perm.INCIDENTS_REVIEW)
DEFAULT_IDENTITY_THRESHOLD = 0.4  # confidence = 1 − евклидово расстояние face-api; 0.4 ⇔ distance < 0.6 (OpenProctorAI, ADR-022)

log = get_logger(__name__)


# ------------------------------------------------------------------ helpers
async def get_session(db: AsyncSession, session_id: str) -> ExamSession:
    s = (await db.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one_or_none()
    if s is None:
        raise NotFound("Сессия не найдена")
    return s


async def get_session_for_user(db: AsyncSession, session_id: str, user: CurrentUser, *, staff_ok: bool = True) -> ExamSession:
    """Владелец сессии либо сотрудник организации с правами чтения (backend — граница доверия, ТЗ §4)."""
    s = await get_session(db, session_id)
    if s.organization_id != user.organization_id:
        raise NotFound("Сессия не найдена")
    if s.user_id == user.id:
        return s
    if staff_ok and user.has_any(*STAFF_READ):
        return s
    raise Forbidden("Нет доступа к этой сессии")


def _remaining(session: ExamSession) -> int | None:
    if not session.deadline_at:
        return None
    return max(0, int((session.deadline_at - utcnow()).total_seconds()))


async def _exam(db: AsyncSession, exam_id: str) -> Exam:
    exam = (await db.execute(select(Exam).options(*exam_service.EXAM_LOAD).where(Exam.id == exam_id))).scalar_one_or_none()
    if exam is None:
        raise NotFound("Экзамен не найден")
    return exam


async def _publish_status(session: ExamSession, previous: str, reason: str | None = None) -> None:
    await publish_event(
        "session.status",
        {"status": session.status.value, "previous_status": previous, "reason": reason, "deadline_at": iso(session.deadline_at), "server_time": iso(utcnow())},
        session_id=session.id, exam_id=session.exam_id, organization_id=session.organization_id,
    )


# ---------------------------------------------------------------- snapshots
async def build_snapshots(db: AsyncSession, exam: Exam, accommodations: dict[str, Any] | None) -> dict[str, Any]:
    """Политика, AI-профиль и версии моделей фиксируются на момент старта сессии (ТЗ §22)."""
    policy = (await db.execute(select(ProctoringPolicy).where(ProctoringPolicy.id == exam.policy_id))).scalar_one_or_none() if exam.policy_id else None
    profile = (await db.execute(select(AIProfile).where(AIProfile.id == exam.ai_profile_id))).scalar_one_or_none() if exam.ai_profile_id else None
    detectors = dict((policy.detectors if policy else {}) or {})
    if exam.detectors:
        detectors.update(exam.detectors)
    disabled = list((accommodations or {}).get("disabled_detectors") or [])
    for d in disabled:
        detectors[d] = False
    # accommodations: gaze/behavior rules → отключённые сигналы: не входят в риск и вердикт (ТЗ §27, ADR-022)
    signal_map = {"gaze_proxy": ["gaze_away"], "head_pose": ["head_away"], "voice_activity": ["voice_activity", "multiple_speakers"], "phone_object": ["phone", "book_paper", "second_device", "headphones"], "face_presence": ["face_missing"], "multiple_faces": ["multiple_faces"], "identity_drift": ["identity_mismatch"], "browser_guard": [], "sensor_guard": [], "scene_quality": ["scene_quality_low"]}
    disabled_signals = sorted({sig for d, on in detectors.items() if on is False for sig in signal_map.get(d, [])} | set((accommodations or {}).get("disabled_signals") or []))
    if profile is not None:
        profile_cfg = dict(profile.config)
        profile_cfg.update({"id": profile.kind, "version": profile.version, "name": profile.name})
        profile_cfg["disabled_signals"] = sorted(set(profile_cfg.get("disabled_signals") or []) | set(profile.disabled_signals or []) | set(disabled_signals))
    else:
        from risk_engine import load_profile

        profile_cfg = load_profile("balanced").to_dict()
        profile_cfg["disabled_signals"] = disabled_signals
    policy_snapshot = {
        "policy_id": policy.id if policy else None, "policy_version": policy.version if policy else None, "mode": exam.proctoring_mode.value,
        "detectors": detectors, "thresholds": (policy.thresholds if policy else None) or {}, "identity": (policy.identity if policy else None) or {"face_verification": exam.require_identity, "liveness": "active", "threshold": DEFAULT_IDENTITY_THRESHOLD},
        "evidence": (policy.evidence if policy else None) or {"pre_seconds": settings.evidence_pre_seconds_default, "post_seconds": settings.evidence_post_seconds_default, "retention_days": settings.evidence_retention_days_default},
        "offline": {"policy": exam.offline_policy.value, "grace_seconds": exam.offline_grace_seconds, "heartbeat_seconds": settings.heartbeat_interval_seconds},
        "browser": {"require_fullscreen": exam.require_fullscreen, "require_screen_share": exam.require_screen_share, "block_copy_paste": exam.block_copy_paste, "lockdown": exam.lockdown_level},
        "privacy": (policy.privacy if policy else None) or {"notice_version": "2026-09", "live_video_allowed": exam.proctoring_mode.value in ("MANUAL", "HYBRID"), "screen_monitoring": exam.proctoring_mode.value in ("MANUAL", "HYBRID")},
        "inference": (policy.inference if policy else None) or {"min_fps": 2, "max_fps": 10, "backend_preference": ["webgpu", "wasm", "cpu"]},
        # чувствительность OpenProctorAI замораживается на старте сессии вместе с политикой (ADR-007, ADR-022)
        "sensitivity": policy_service.resolve_sensitivity(policy.sensitivity if policy else None),
        "accommodations": accommodations or {},
    }
    versions = (await db.execute(select(AIModel.code, AIModelVersion.version).join(AIModelVersion, AIModelVersion.model_id == AIModel.id).where(AIModelVersion.is_active.is_(True)))).all()
    model_versions = {code: ver for code, ver in versions}
    return {"policy": policy_snapshot, "ai_profile": profile_cfg, "model_versions": model_versions}


# ------------------------------------------------------------- create/resume
async def create_or_resume(db: AsyncSession, user: CurrentUser, exam_id: str, client_info: dict[str, Any] | None) -> ExamSession:
    if not user.has(Perm.SESSIONS_TAKE):
        raise Forbidden("Только студент может начать экзамен")
    exam = await _exam(db, exam_id)
    if exam.organization_id != user.organization_id:
        raise NotFound("Экзамен не найден")
    active = (await db.execute(select(ExamSession).where(ExamSession.exam_id == exam.id, ExamSession.user_id == user.id, ExamSession.status.not_in([SessionStatus.COMPLETED, SessionStatus.TERMINATED])))).scalar_one_or_none()
    if active is not None:
        return active
    view = await exam_service.student_view(db, user, exam)
    if not view["can_start"]:
        raise Conflict("Экзамен недоступен", code=f"exam_{view['reason']}", details={"reason": view["reason"]})
    assignments = await exam_service.assignments_for_user(db, exam.id, user.id)
    _start, _end, _attempts, extra = exam_service.effective_window(exam, assignments)
    accommodations: dict[str, Any] = {}
    for a in assignments:
        if a.accommodations:
            accommodations.update(a.accommodations)
    used = (await db.execute(select(func.count()).select_from(ExamSession).where(ExamSession.exam_id == exam.id, ExamSession.user_id == user.id))).scalar_one()
    snaps = await build_snapshots(db, exam, accommodations)
    session = ExamSession(
        organization_id=user.organization_id, exam_id=exam.id, user_id=user.id, assignment_id=assignments[0].id if assignments else None, attempt_no=used + 1,
        status=SessionStatus.CREATED, proctoring_mode=exam.proctoring_mode, policy_snapshot=snaps["policy"], ai_profile_snapshot=snaps["ai_profile"], model_versions=snaps["model_versions"],
        policy_version=snaps["policy"].get("policy_version"), ai_profile_version=snaps["ai_profile"].get("version"), client_info=client_info, ip=user.ip, user_agent=(user.user_agent or "")[:512] or None,
        identity_status=IdentityStatus.PENDING if exam.require_identity else IdentityStatus.NOT_REQUIRED, extra_time_minutes=extra, max_score=exam_service.exam_max_score(exam),
    )
    db.add(session)
    await db.flush()
    order, option_orders = randomization.build_snapshot(exam, session.id)
    session.question_order = order
    session.option_orders = option_orders
    session.max_score = round(sum(float(q["points"]) for q in order), 4)
    db.add(session)
    await db.flush()
    await write_audit(db, action="session.create", object_type="exam_session", object_id=session.id, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, new_values={"exam_id": exam.id, "attempt_no": session.attempt_no, "policy_version": session.policy_version, "ai_profile_version": session.ai_profile_version, "model_versions": session.model_versions}, ip=user.ip, user_agent=user.user_agent)
    return session


# --------------------------------------------------------------- transitions
async def _transition(db: AsyncSession, session: ExamSession, target: SessionStatus, *, reason: str | None = None) -> None:
    assert_transition("session", session.status.value, target.value)
    previous = session.status.value
    session.status = target
    db.add(session)
    await db.flush()
    await _publish_status(session, previous, reason)


async def system_check(db: AsyncSession, user: CurrentUser, session: ExamSession, data: SystemCheckIn) -> ExamSession:
    if session.user_id != user.id:
        raise Forbidden("Нет доступа")
    if session.status not in (SessionStatus.CREATED, SessionStatus.SYSTEM_CHECK, SessionStatus.IDENTITY_CHECK, SessionStatus.READY):
        raise InvalidTransition("System check доступен только до начала экзамена")
    exam = await _exam(db, session.exam_id)
    now = utcnow()
    session.system_check = {**data.model_dump(exclude={"client_info"}), "checked_at": iso(now)}
    if data.client_info:
        session.client_info = {**(session.client_info or {}), **data.client_info}
    if data.ai_fallback:
        metrics.client_ai_fallback_total.inc()
    if session.status == SessionStatus.CREATED:
        await _transition(db, session, SessionStatus.SYSTEM_CHECK)
    elif session.status == SessionStatus.SYSTEM_CHECK:
        await _transition(db, session, SessionStatus.SYSTEM_CHECK)
    if data.passed and session.status == SessionStatus.SYSTEM_CHECK:
        if exam.require_identity and session.identity_status != IdentityStatus.VERIFIED:
            await _transition(db, session, SessionStatus.IDENTITY_CHECK)
        else:
            await _transition(db, session, SessionStatus.READY)
    db.add(session)
    return session


async def consent(db: AsyncSession, user: CurrentUser, session: ExamSession, data: ConsentIn) -> ExamSession:
    if session.user_id != user.id:
        raise Forbidden("Нет доступа")
    if not data.accepted:
        raise ValidationFailed("Без согласия/уведомления экзамен с прокторингом невозможен (ТЗ §7)")
    now = utcnow()
    db.add(ConsentRecord(organization_id=session.organization_id, user_id=user.id, session_id=session.id, notice_version=data.notice_version, scopes=data.scopes, accepted=True, ip=user.ip, user_agent=(user.user_agent or "")[:512] or None))
    session.consent_version = data.notice_version
    session.consent_accepted_at = now
    db.add(session)
    await write_audit(db, action="session.consent", object_type="exam_session", object_id=session.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id, new_values={"notice_version": data.notice_version, "scopes": data.scopes}, ip=user.ip)
    return session


async def start(db: AsyncSession, user: CurrentUser, session: ExamSession) -> ExamSession:
    if session.user_id != user.id:
        raise Forbidden("Нет доступа")
    if session.status != SessionStatus.READY:
        raise InvalidTransition("Сессия не готова к старту: пройдите system check, согласие и идентификацию")
    exam = await _exam(db, session.exam_id)
    if exam.status != ExamStatus.PUBLISHED:
        raise Conflict("Экзамен не опубликован")
    if session.consent_accepted_at is None:
        raise Conflict("Требуется подтверждение уведомления о политике обработки данных", code="consent_required")
    now = utcnow()
    session.started_at = now
    session.deadline_at = now + timedelta(minutes=exam.duration_minutes + (session.extra_time_minutes or 0))
    assignments = await exam_service.assignments_for_user(db, exam.id, user.id)
    _s, end, _a, _e = exam_service.effective_window(exam, assignments)
    if end and end < session.deadline_at:
        session.deadline_at = end  # дедлайн не позже конца окна
    session.last_heartbeat_at = now
    await _transition(db, session, SessionStatus.IN_PROGRESS, reason="started")
    metrics.active_exam_sessions.inc()
    await publish_event("exam.time_sync", {"server_time": iso(now), "deadline_at": iso(session.deadline_at), "remaining_seconds": _remaining(session)}, session_id=session.id, exam_id=session.exam_id)
    await write_audit(db, action="session.start", object_type="exam_session", object_id=session.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id, new_values={"started_at": iso(now), "deadline_at": iso(session.deadline_at)}, ip=user.ip)
    return session


# ------------------------------------------------------------------- answers
async def _question_points(session: ExamSession) -> dict[str, float]:
    return {q["question_id"]: float(q["points"]) for q in (session.question_order or [])}


async def save_answers(db: AsyncSession, user: CurrentUser, session: ExamSession, batch: AnswerBatchIn) -> list[dict[str, Any]]:
    if session.user_id != user.id:
        raise Forbidden("Нет доступа")
    if session.status not in (SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE):
        if session.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED, SessionStatus.SUBMITTING):
            raise Conflict("Ответы после отправки изменять нельзя", code="session_locked")
        raise InvalidTransition("Ответы принимаются только во время экзамена")
    now = utcnow()
    if session.deadline_at and now > session.deadline_at + timedelta(seconds=30):
        raise Conflict("Время экзамена истекло", code="deadline_passed")
    points = await _question_points(session)
    results = []
    for item in batch.answers:
        started = time.perf_counter()
        results.append(await _save_one(db, session, item, points, batch.source, now))
        metrics.autosave_latency.observe(time.perf_counter() - started)
    if session.status == SessionStatus.TEMP_OFFLINE:
        # получение ответов = связь восстановлена
        from . import session_runtime

        await session_runtime.process_heartbeat(db, session)
    return results


async def _save_one(db: AsyncSession, session: ExamSession, item: AnswerIn, points: dict[str, float], source: str, now) -> dict[str, Any]:  # noqa: ANN001
    if item.question_id not in points:
        return {"question_id": item.question_id, "version": 0, "server_timestamp": now, "accepted": False, "reason": "question_not_in_session"}
    existing_rev = (await db.execute(select(AnswerRevision).where(AnswerRevision.idempotency_key == item.idempotency_key))).scalar_one_or_none()
    if existing_rev is not None:
        return {"question_id": item.question_id, "version": existing_rev.version, "server_timestamp": existing_rev.server_timestamp, "accepted": True, "duplicate": True}
    answer = (await db.execute(select(StudentAnswer).where(StudentAnswer.session_id == session.id, StudentAnswer.question_id == item.question_id))).scalar_one_or_none()
    if answer is None:
        answer = StudentAnswer(session_id=session.id, question_id=item.question_id, answer=None, version=0, max_points=points[item.question_id])
        db.add(answer)
        await db.flush()
    if item.client_timestamp and answer.last_client_timestamp and item.client_timestamp < answer.last_client_timestamp and source == "offline_sync":
        # более старая offline-ревизия не перекрывает более новую (без потери: сохраняем в истории)
        answer.version += 1
        db.add(AnswerRevision(answer_id=answer.id, version=answer.version, answer=item.answer, idempotency_key=item.idempotency_key, client_timestamp=item.client_timestamp, server_timestamp=now, source=source, actor_id=session.user_id, reason="stale_offline_revision"))
        await db.flush()
        return {"question_id": item.question_id, "version": answer.version, "server_timestamp": now, "accepted": True, "reason": "stale_not_applied"}
    answer.version += 1
    answer.answer = item.answer
    answer.last_client_timestamp = item.client_timestamp
    db.add(answer)
    db.add(AnswerRevision(answer_id=answer.id, version=answer.version, answer=item.answer, idempotency_key=item.idempotency_key, client_timestamp=item.client_timestamp, server_timestamp=now, source=source, actor_id=session.user_id))
    await db.flush()
    return {"question_id": item.question_id, "version": answer.version, "server_timestamp": now, "accepted": True}


async def list_answers(db: AsyncSession, session: ExamSession) -> list[StudentAnswer]:
    return list((await db.execute(select(StudentAnswer).where(StudentAnswer.session_id == session.id).order_by(StudentAnswer.created_at))).scalars().all())


# -------------------------------------------------------------- submit/grade
async def _grade_session(db: AsyncSession, session: ExamSession) -> None:
    points = await _question_points(session)
    qids = list(points)
    questions = {q.id: q for q in (await db.execute(select(Question).options(selectinload(Question.options)).where(Question.id.in_(qids)))).scalars().all()} if qids else {}
    answers = {a.question_id: a for a in await list_answers(db, session)}
    total = 0.0
    pending = False
    for qid, pts in points.items():
        q = questions.get(qid)
        a = answers.get(qid)
        if a is None:
            a = StudentAnswer(session_id=session.id, question_id=qid, answer=None, version=0, max_points=pts)
            db.add(a)
        a.max_points = pts
        a.is_final = True
        if q is None:
            continue
        res = grading.grade(q, a.answer, pts)
        a.auto_score = res.score
        if a.manual_score is not None:
            a.grading_status = GradingStatus.GRADED
            total += a.manual_score
        elif res.status == GradingStatus.PENDING_MANUAL:
            a.grading_status = GradingStatus.PENDING_MANUAL
            pending = True
        else:
            a.grading_status = GradingStatus.AUTO_GRADED
            total += res.score or 0.0
        db.add(a)
    session.score = round(total, 4)
    session.max_score = round(sum(points.values()), 4)
    session.grading_status = GradingStatus.PENDING_MANUAL if pending else GradingStatus.AUTO_GRADED
    db.add(session)
    await db.flush()


async def submit_session(db: AsyncSession, session: ExamSession, *, actor_id: str | None, reason: str, auto: bool = False) -> ExamSession:
    """IN_PROGRESS/TEMP_OFFLINE → SUBMITTING → COMPLETED с автооцениванием (ТЗ §7, §11)."""
    if session.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED):
        return session
    if session.status not in (SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE, SessionStatus.SUBMITTING):
        raise InvalidTransition("Сессия ещё не начата")
    now = utcnow()
    if session.status != SessionStatus.SUBMITTING:
        await _transition(db, session, SessionStatus.SUBMITTING, reason=reason)
    session.submitted_at = session.submitted_at or now
    await _grade_session(db, session)
    session.completed_at = now
    await _transition(db, session, SessionStatus.COMPLETED, reason=reason)
    metrics.active_exam_sessions.dec()
    exam = await _exam(db, session.exam_id)
    if exam.results_visibility == ResultsVisibility.IMMEDIATELY:
        session.results_released_at = now
        db.add(session)
    await write_audit(db, action="session.submit", object_type="exam_session", object_id=session.id, actor_id=actor_id, organization_id=session.organization_id, new_values={"reason": reason, "auto": auto, "score": session.score, "max_score": session.max_score, "grading_status": session.grading_status.value}, ip=None)
    await _finalize_ai(db, session)
    return session


async def _finalize_ai(db: AsyncSession, session: ExamSession) -> None:
    """Итоговый риск и авто-вердикт OpenProctorAI (ADR-022) после завершения. Ошибка не отменяет завершение, но логируется."""
    try:
        from .risk import finalize_session_risk

        await finalize_session_risk(db, session)
    except Exception:  # noqa: BLE001
        log.exception("risk_finalize_failed", session_id=session.id)
    await verdict_service.recompute(db, session)


async def terminate_session(db: AsyncSession, session: ExamSession, *, actor_id: str | None, reason: str) -> ExamSession:
    if session.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED):
        raise InvalidTransition("Сессия уже завершена")
    now = utcnow()
    was_active = session.status in (SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE)
    session.terminated_at = now
    session.terminated_by = actor_id
    session.termination_reason = reason[:255]
    if was_active:
        await _grade_session(db, session)
    await _transition(db, session, SessionStatus.TERMINATED, reason=reason)
    if was_active:
        metrics.active_exam_sessions.dec()
    await publish_event("session.terminated", {"reason": reason, "terminated_by": actor_id, "terminated_at": iso(now)}, session_id=session.id, exam_id=session.exam_id, organization_id=session.organization_id)
    await write_audit(db, action="session.terminate", object_type="exam_session", object_id=session.id, actor_id=actor_id, organization_id=session.organization_id, new_values={"reason": reason}, ip=None)
    await _finalize_ai(db, session)
    return session


async def grade_answer(db: AsyncSession, user: CurrentUser, session: ExamSession, question_id: str, score: float, comment: str | None) -> StudentAnswer:
    if session.status not in (SessionStatus.COMPLETED, SessionStatus.TERMINATED):
        raise InvalidTransition("Оценивать можно только завершённую сессию")
    a = (await db.execute(select(StudentAnswer).where(StudentAnswer.session_id == session.id, StudentAnswer.question_id == question_id))).scalar_one_or_none()
    if a is None:
        raise NotFound("Ответ не найден")
    if score > a.max_points:
        raise ValidationFailed(f"Балл не может превышать {a.max_points}")
    old = {"manual_score": a.manual_score, "grading_status": a.grading_status.value}
    a.manual_score = score
    a.grader_comment = comment
    a.graded_by = user.id
    a.graded_at = utcnow()
    a.grading_status = GradingStatus.GRADED
    db.add(a)
    await _recalc_total(db, session)
    await write_audit(db, action="answer.grade", object_type="student_answer", object_id=a.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id, old_values=old, new_values={"manual_score": score, "comment": comment}, ip=user.ip)
    return a


async def override_answer(db: AsyncSession, user: CurrentUser, session: ExamSession, question_id: str, *, answer: dict[str, Any] | None, score: float | None, reason: str) -> StudentAnswer:
    """Административная процедура изменения ответа после отправки — только с аудитом (ТЗ §11)."""
    a = (await db.execute(select(StudentAnswer).where(StudentAnswer.session_id == session.id, StudentAnswer.question_id == question_id))).scalar_one_or_none()
    if a is None:
        raise NotFound("Ответ не найден")
    old = {"answer": a.answer, "auto_score": a.auto_score, "manual_score": a.manual_score, "version": a.version}
    now = utcnow()
    if answer is not None:
        a.version += 1
        a.answer = answer
        db.add(AnswerRevision(answer_id=a.id, version=a.version, answer=answer, idempotency_key=f"admin-{a.id}-{a.version}", client_timestamp=None, server_timestamp=now, source="admin", actor_id=user.id, reason=reason))
        q = (await db.execute(select(Question).options(selectinload(Question.options)).where(Question.id == question_id))).scalar_one()
        res = grading.grade(q, answer, a.max_points)
        a.auto_score = res.score
        if res.status == GradingStatus.AUTO_GRADED:
            a.grading_status = GradingStatus.AUTO_GRADED
    if score is not None:
        if score > a.max_points:
            raise ValidationFailed(f"Балл не может превышать {a.max_points}")
        a.manual_score = score
        a.graded_by = user.id
        a.graded_at = now
        a.grading_status = GradingStatus.GRADED
    a.grader_comment = f"[override] {reason}"
    db.add(a)
    await _recalc_total(db, session)
    await write_audit(db, action="answer.override", object_type="student_answer", object_id=a.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id, old_values=old, new_values={"answer": a.answer, "auto_score": a.auto_score, "manual_score": a.manual_score, "version": a.version, "reason": reason}, ip=user.ip, user_agent=user.user_agent)
    return a


async def _recalc_total(db: AsyncSession, session: ExamSession) -> None:
    answers = await list_answers(db, session)
    total = 0.0
    pending = False
    for a in answers:
        if a.manual_score is not None:
            total += a.manual_score
        elif a.grading_status == GradingStatus.PENDING_MANUAL:
            pending = True
        else:
            total += a.auto_score or 0.0
    session.score = round(total, 4)
    session.grading_status = GradingStatus.PENDING_MANUAL if pending else GradingStatus.GRADED
    db.add(session)
    await db.flush()
    await verdict_service.recompute(db, session)  # процент балла влияет на passed/failed при отсутствии нарушений


# ------------------------------------------------------------------- output
async def consent_notice_version(db: AsyncSession, organization_id: str) -> str | None:
    row = (await db.execute(select(SystemSetting).where(SystemSetting.key == "consent_notice", (SystemSetting.organization_id == organization_id) | (SystemSetting.organization_id.is_(None))).order_by(SystemSetting.organization_id.desc()))).scalars().first()
    if row and row.value:
        return str(row.value.get("version") or "2026-09")
    return "2026-09"


async def build_session_out(db: AsyncSession, session: ExamSession, *, include_questions: bool = True, staff_view: bool = False) -> dict[str, Any]:
    """staff_view — представление для сотрудника: добавляет AI-вердикт и решение по нему (студенту — только annulled)."""
    exam = await _exam(db, session.exam_id)
    policy = session.policy_snapshot or {}
    identity = dict(policy.get("identity", {}))
    # есть ли эталонное фото (ТЗ §12: сверка «если оно доступно»): без него клиент сразу идёт в liveness
    identity["reference_available"] = identity.get("face_verification") is not False and await reference_photo.reference_available(db, session.user_id)
    requirements = {
        **policy.get("browser", {}), "require_identity": exam.require_identity, "require_screen_share": exam.require_screen_share, "require_fullscreen": exam.require_fullscreen,
        "require_camera": exam.require_camera, "require_mic": exam.require_mic, "block_copy_paste": exam.block_copy_paste, "lockdown_level": exam.lockdown_level,
        "proctoring_mode": session.proctoring_mode.value, "detectors": policy.get("detectors", {}), "thresholds": policy.get("thresholds", {}), "identity": identity,
        "evidence": policy.get("evidence", {}), "offline": policy.get("offline", {}), "inference": policy.get("inference", {}), "privacy": policy.get("privacy", {}),
        "sensitivity": policy_service.resolve_sensitivity(policy.get("sensitivity")),
        "risk_profile": session.ai_profile_snapshot or {}, "model_versions": session.model_versions or {}, "consent_notice_version": await consent_notice_version(db, session.organization_id),
        "heartbeat_seconds": settings.heartbeat_interval_seconds,
    }
    questions_out: list[dict[str, Any]] = []
    if include_questions and session.status in (SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE, SessionStatus.SUBMITTING):
        qids = [q["question_id"] for q in (session.question_order or [])]
        qmap = {q.id: q for q in (await db.execute(select(Question).options(selectinload(Question.options)).where(Question.id.in_(qids)))).scalars().all()} if qids else {}
        for item in session.question_order or []:
            q = qmap.get(item["question_id"])
            if q is None:
                continue
            order = (session.option_orders or {}).get(q.id)
            opts = {o.id: o for o in q.options}
            if q.question_type in (QuestionType.SINGLE_CHOICE, QuestionType.MULTIPLE_CHOICE, QuestionType.TRUE_FALSE):
                ids = order or [o.id for o in sorted(q.options, key=lambda o: o.order_index)]
                options = [{"id": o.id, "text": o.text, "match_key": o.match_key, "payload": o.payload} for oid in ids if (o := opts.get(oid))]
            else:
                options = []
            questions_out.append({"question_id": q.id, "position": item["position"], "section_id": item["section_id"], "question_type": q.question_type.value, "text": q.text, "points": item["points"], "media_url": q.media_url, "media_file_id": q.media_file_id, "options": options, "config": grading.public_config(q, order)})
    answers = [{"question_id": a.question_id, "answer": a.answer, "version": a.version, "updated_at": a.updated_at, "is_final": a.is_final} for a in await list_answers(db, session)] if include_questions else []
    verdict = verdict_service.verdict_fields(session) if staff_view else {"annulled": session.annulled}
    return {
        **verdict,
        "id": session.id, "exam_id": session.exam_id, "exam_title": exam.title, "user_id": session.user_id, "attempt_no": session.attempt_no, "status": session.status.value, "proctoring_mode": session.proctoring_mode.value,
        "identity_status": session.identity_status.value, "started_at": session.started_at, "deadline_at": session.deadline_at, "remaining_seconds": _remaining(session), "submitted_at": session.submitted_at, "completed_at": session.completed_at,
        "terminated_at": session.terminated_at, "termination_reason": session.termination_reason, "consent_accepted_at": session.consent_accepted_at, "consent_version": session.consent_version, "system_check": session.system_check,
        "sensor_status": session.sensor_status, "last_event_seq": session.last_event_seq, "reconnect_count": session.reconnect_count, "offline_seconds_total": session.offline_seconds_total, "policy_version": session.policy_version,
        "ai_profile_version": session.ai_profile_version, "grading_status": session.grading_status.value, "score": session.score if session.status == SessionStatus.COMPLETED else None, "max_score": session.max_score,
        "requirements": requirements, "questions": questions_out, "answers": answers, "server_time": utcnow(), "extra_time_minutes": session.extra_time_minutes,
        "duration_minutes": exam.duration_minutes, "exam_instructions": exam.instructions, "exam_rules_text": exam.rules_text, "allowed_materials": exam.allowed_materials,
    }


async def sync_state(db: AsyncSession, session: ExamSession) -> dict[str, Any]:
    answers = [{"question_id": a.question_id, "answer": a.answer, "version": a.version, "updated_at": a.updated_at, "is_final": a.is_final} for a in await list_answers(db, session)]
    return {"session_id": session.id, "status": session.status.value, "server_time": utcnow(), "deadline_at": session.deadline_at, "remaining_seconds": _remaining(session), "acked_event_seq": session.last_event_seq, "answers": answers}


async def results(db: AsyncSession, user: CurrentUser, session: ExamSession) -> dict[str, Any]:
    exam = await _exam(db, session.exam_id)
    is_owner = session.user_id == user.id
    staff = user.has_any(Perm.RESULTS_READ, Perm.RESULTS_GRADE)
    now = utcnow()
    visible, why = True, None
    if is_owner and not staff:
        vis = exam.results_visibility
        if session.status != SessionStatus.COMPLETED:
            visible, why = False, "not_completed"
        elif vis == ResultsVisibility.HIDDEN:
            visible, why = False, "hidden_by_policy"
        elif vis == ResultsVisibility.AFTER_REVIEW and session.results_released_at is None:
            visible, why = False, "awaiting_review"
        elif vis == ResultsVisibility.AFTER_WINDOW and exam.window_end and now < exam.window_end and session.results_released_at is None:
            visible, why = False, "awaiting_window_end"
    elif not is_owner and not staff:
        raise Forbidden("Нет доступа к результатам")
    percent = round(session.score / session.max_score * 100, 2) if session.score is not None and session.max_score else None
    passed = None if percent is None or exam.pass_score_percent is None else percent >= exam.pass_score_percent
    if session.annulled:
        passed = False  # «Аннулировать» — решение человека; AI-вердикт и риск студенту не показываются (ADR-022)
    questions_out: list[dict[str, Any]] = []
    if visible:
        qids = [q["question_id"] for q in (session.question_order or [])]
        qmap = {q.id: q for q in (await db.execute(select(Question).options(selectinload(Question.options)).where(Question.id.in_(qids)))).scalars().all()} if qids else {}
        amap = {a.question_id: a for a in await list_answers(db, session)}
        for item in session.question_order or []:
            q = qmap.get(item["question_id"])
            a = amap.get(item["question_id"])
            if q is None:
                continue
            score = None if a is None else (a.manual_score if a.manual_score is not None else a.auto_score)
            # тот же порядок вариантов, что студент видел на экзамене, и публичная часть конфигурации:
            # без них ответ пришлось бы показывать сырым JSON (ТЗ §27)
            order = (session.option_orders or {}).get(q.id)
            opts = {o.id: o for o in q.options}
            ids = order or [o.id for o in sorted(q.options, key=lambda o: o.order_index)]
            result_options = [{"id": o.id, "text": o.text} for oid in ids if (o := opts.get(oid))]
            questions_out.append({
                "question_id": q.id, "position": item["position"], "question_type": q.question_type.value, "text": q.text, "max_points": item["points"], "answer": a.answer if a else None,
                "options": result_options, "config": grading.public_config(q, order),
                "auto_score": a.auto_score if a else None, "manual_score": a.manual_score if a else None, "score": score, "grading_status": a.grading_status.value if a else "NOT_GRADED",
                "grader_comment": a.grader_comment if a else None, "correct_answer": grading.correct_answer_for(q) if (staff or vis_show_correct(exam)) else None, "explanation": q.explanation if (staff or vis_show_correct(exam)) else None,
            })
    appeal_deadline = (session.completed_at + timedelta(hours=exam.appeal_window_hours)) if (exam.appeals_enabled and session.completed_at) else None
    return {
        "session_id": session.id, "exam_id": exam.id, "exam_title": exam.title, "status": session.status.value, "grading_status": session.grading_status.value,
        "score": session.score if visible else None, "max_score": session.max_score, "percent": percent if visible else None, "passed": passed if (visible or session.annulled) else None, "pass_score_percent": exam.pass_score_percent,
        "annulled": session.annulled,
        "visible": visible, "visibility_reason": why, "released_at": session.results_released_at, "started_at": session.started_at, "completed_at": session.completed_at, "questions": questions_out,
        "appeals_enabled": exam.appeals_enabled, "appeal_deadline": appeal_deadline, "server_time": now,
    }


def vis_show_correct(exam: Exam) -> bool:
    return exam.results_visibility in (ResultsVisibility.IMMEDIATELY, ResultsVisibility.AFTER_WINDOW)


async def list_mine(db: AsyncSession, user: CurrentUser) -> list[ExamSession]:
    return list((await db.execute(select(ExamSession).where(ExamSession.user_id == user.id).order_by(ExamSession.created_at.desc()))).scalars().all())
