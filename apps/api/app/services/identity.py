"""Идентификация и liveness (ТЗ §12): порог настраивается, низкое качество → повтор, не нарушение."""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import Forbidden, InvalidTransition
from ..core.states import SessionStatus
from ..core.time import utcnow
from ..models.exam import ExamSession, IdentityCheck, IdentityStatus
from ..models.proctoring import ProctoringEvent
from ..schemas.identity import IdentityCheckIn
from ..ws.publish import publish_event
from . import openproctor

MAX_ATTEMPTS = 5
LOW_QUALITY = 0.4
CHALLENGES = [{"kind": "blink", "timeout_s": 10}, {"kind": "turn_left", "timeout_s": 10}, {"kind": "turn_right", "timeout_s": 10}, {"kind": "look_up", "timeout_s": 10}]


DEFAULT_THRESHOLD = 0.4  # confidence = 1 − евклидово расстояние дескрипторов face-api; 0.4 ⇔ distance < 0.6 (OpenProctorAI, ADR-022)


def _threshold(session: ExamSession) -> float:
    return float(((session.policy_snapshot or {}).get("identity") or {}).get("threshold", DEFAULT_THRESHOLD))


def _next_challenge(attempts: int) -> dict[str, Any]:
    return CHALLENGES[attempts % len(CHALLENGES)]


async def record_check(db: AsyncSession, user: CurrentUser, session: ExamSession, data: IdentityCheckIn) -> dict[str, Any]:
    if session.user_id != user.id:
        raise Forbidden("Нет доступа")
    if session.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED):
        raise InvalidTransition("Сессия завершена")
    threshold = _threshold(session)
    quality = data.quality_score if data.quality_score is not None else 1.0
    attempts = (await db.execute(select(func.count()).select_from(IdentityCheck).where(IdentityCheck.session_id == session.id, IdentityCheck.check_type == data.check_type))).scalar_one()
    if quality < LOW_QUALITY or data.client_result == "retry":
        result, reason = "retry", data.reason or "low_quality"
    elif data.check_type in ("face_verify", "periodic"):
        # confidence — вероятность «тот же человек» (калибровка эмбеддера). Решение клиента «не совпало»
        # сервер не переигрывает числом: сверка пройдена, только если и клиент не отказал, и порог выполнен.
        if data.confidence is None:
            result, reason = "retry", "no_confidence"
        elif data.client_result == "failed" or data.confidence < threshold:
            result, reason = "failed", "below_threshold"
        else:
            result, reason = "passed", None
    else:  # liveness
        if data.client_result == "passed" or (data.confidence is not None and data.confidence >= threshold):
            result, reason = "passed", None
        else:
            result, reason = "failed", data.reason or "liveness_failed"
    check = IdentityCheck(
        organization_id=session.organization_id, session_id=session.id, user_id=user.id, check_type=data.check_type, result=result, confidence=data.confidence, quality_score=data.quality_score,
        threshold=threshold, model_version=data.model_version or (session.model_versions or {}).get("face_api"), challenge=data.challenge, reference_media_id=(user.user.reference_photo_media_id if user.user else None),
        capture_media_id=data.capture_media_id, reason=reason,
    )
    db.add(check)
    await db.flush()
    attempts += 1
    message = {"passed": "Проверка пройдена", "retry": "Не удалось выполнить проверку: улучшите освещение и расположите лицо в рамке, затем повторите", "failed": "Проверка не подтверждена. Попробуйте ещё раз"}[result]
    if data.check_type == "periodic":
        if result == "failed":
            # IDENTITY_MISMATCH — событие для Risk Engine (ТЗ §13), решение принимает человек
            db.add(ProctoringEvent(organization_id=session.organization_id, session_id=session.id, event_type="IDENTITY_MISMATCH", source="server", detector="identity_drift", started_at=utcnow(), ended_at=utcnow(), confidence=1.0 - (data.confidence or 0.0), quality_score=quality, severity="high", severity_score=openproctor.severity_for("IDENTITY_MISMATCH"), is_technical=False, model_version=check.model_version, payload_json={"identity_check_id": check.id, "threshold": threshold}, client_event_id=f"identity-{check.id}", sequence_no=session.last_event_seq))
            await db.flush()
            try:
                from .incidents import process_session_incidents
                from .risk import evaluate_session

                await process_session_incidents(db, session)  # как любое нарушение — сразу в очередь проктора (ADR-022)
                await evaluate_session(db, session)
            except Exception:  # noqa: BLE001
                pass
    else:
        policy_identity = (session.policy_snapshot or {}).get("identity") or {}
        needs_liveness = str(policy_identity.get("liveness", "passive")) != "none"
        if result == "passed":
            if data.check_type == "face_verify" and needs_liveness:
                # ждём liveness, если он ещё не пройден
                live_ok = (await db.execute(select(func.count()).select_from(IdentityCheck).where(IdentityCheck.session_id == session.id, IdentityCheck.check_type.in_(["liveness_active", "liveness_passive"]), IdentityCheck.result == "passed"))).scalar_one()
                if not live_ok:
                    session.identity_status = IdentityStatus.RETRY
                    message = "Лицо подтверждено. Выполните проверку liveness"
            if data.check_type.startswith("liveness") and bool(policy_identity.get("face_verification", True)):
                face_ok = (await db.execute(select(func.count()).select_from(IdentityCheck).where(IdentityCheck.session_id == session.id, IdentityCheck.check_type == "face_verify", IdentityCheck.result == "passed"))).scalar_one()
                if not face_ok and user.user and user.user.reference_photo_media_id:
                    session.identity_status = IdentityStatus.RETRY
                    message = "Liveness пройден. Выполните сравнение с эталонным фото"
            if message == "Проверка пройдена":
                session.identity_status = IdentityStatus.VERIFIED
                if session.status == SessionStatus.IDENTITY_CHECK:
                    previous = session.status.value
                    session.status = SessionStatus.READY
                    await publish_event("session.status", {"status": "READY", "previous_status": previous, "reason": "identity_verified", "server_time": utcnow().isoformat()}, session_id=session.id, exam_id=session.exam_id)
        elif result == "retry":
            session.identity_status = IdentityStatus.RETRY
        else:
            session.identity_status = IdentityStatus.FAILED if attempts >= MAX_ATTEMPTS else IdentityStatus.RETRY
            if attempts >= MAX_ATTEMPTS:
                message = "Автоматическая проверка не пройдена. Обратитесь к проктору для ручного подтверждения личности"
        db.add(session)
    await db.flush()
    await write_audit(db, action="identity.check", object_type="exam_session", object_id=session.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id, new_values={"check_type": data.check_type, "result": result, "confidence": data.confidence, "quality": data.quality_score, "model_version": check.model_version}, ip=user.ip)
    return {"check": check, "identity_status": session.identity_status.value, "session_status": session.status.value, "attempts": attempts, "max_attempts": MAX_ATTEMPTS, "next_challenge": _next_challenge(attempts) if result != "passed" else None, "message": message, "server_time": utcnow()}


async def manual_override(db: AsyncSession, user: CurrentUser, session: ExamSession, *, verified: bool, comment: str) -> ExamSession:
    """Ручное подтверждение личности проктором/преподавателем (human-in-the-loop, ADR-003)."""
    old = session.identity_status.value
    session.identity_status = IdentityStatus.VERIFIED if verified else IdentityStatus.FAILED
    if verified and session.status == SessionStatus.IDENTITY_CHECK:
        previous = session.status.value
        session.status = SessionStatus.READY
        await publish_event("session.status", {"status": "READY", "previous_status": previous, "reason": "identity_manual_override", "server_time": utcnow().isoformat()}, session_id=session.id, exam_id=session.exam_id)
    db.add(IdentityCheck(organization_id=session.organization_id, session_id=session.id, user_id=session.user_id, check_type="manual", result="passed" if verified else "failed", reason=comment[:255], model_version=None))
    db.add(session)
    await db.flush()
    await write_audit(db, action="identity.manual_override", object_type="exam_session", object_id=session.id, actor_id=user.id, actor_role=user.primary_role, organization_id=session.organization_id, old_values={"identity_status": old}, new_values={"identity_status": session.identity_status.value, "comment": comment}, ip=user.ip)
    return session


async def list_checks(db: AsyncSession, session: ExamSession) -> list[IdentityCheck]:
    return list((await db.execute(select(IdentityCheck).where(IdentityCheck.session_id == session.id).order_by(IdentityCheck.created_at))).scalars().all())
