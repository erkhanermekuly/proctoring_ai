"""Личность перед попыткой HYBRID_IDENTITY (ADR-013, ADR-HYBRID-001).

Проверка личности — единственная фаза, в которой профиль отличается от LOCAL_ONLY. Попытка
допускается к старту только по серверной записи допуска (``LocalIdentityConfirmation``):
статус READY ставит сервер, флаг интерфейса ничего не решает.

- ``POST /sessions/{id}/identity-hybrid/challenge`` (``sessions.self``) — одноразовый challenge
  на 120 с, привязанный к организации, студенту, попытке и версии политики. Если серверная
  проверка невозможна (нет модели, PAD или эталона из утверждённого источника), challenge не
  выдаётся и проба лица не отправляется вовсе: 409 ``IDENTITY_SERVER_CHECK_UNAVAILABLE``.
- ``POST /sessions/{id}/identity-hybrid/verify`` (``sessions.self``) — одна проба лица (JPEG или
  PNG, заголовок ``X-Identity-Challenge``). Всё, что можно проверить без тела, проверяется до его
  чтения; challenge погашается до чтения тела. Затем: пригодность кадра → PAD → сравнение 1:1 с
  эталоном этого студента → итог. Проба остаётся в памяти и не сохраняется; клиент получает итог
  без сходства, порога и подробностей модели. Повтор с тем же challenge возвращает то же решение.
- ``GET /sessions/{id}/identity-hybrid`` (``identity.review``) — история проверок попытки:
  итоги, причины и версии, без изображений и признаков.
- ``POST /sessions/{id}/identity-hybrid/in-person`` (``identity.review``) — сотрудник
  подтвердил личность очно или по утверждённой ручной процедуре; самоподтверждение запрещено.
- ``POST /sessions/{id}/identity-hybrid/recheck`` (``identity.review``) — сотрудник повторно
  сверил документ во время экзамена, когда сверка на устройстве прервалась. Это не допуск.

Итоги: ``VERIFIED`` (допуск), ``RETRY`` (переснять в пределах лимита), ``MANUAL_REVIEW``
(решает сотрудник), ``UNAVAILABLE`` (серверная проверка невозможна — решает сотрудник). Отказ
алгоритма не означает нарушения.
"""

import asyncio
import hashlib
import logging
import secrets
import time
from datetime import datetime, timedelta
from threading import BoundedSemaphore
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session, owned_session
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.device_enrollment_api import InPersonConfirm, confirm_session, limit
from app.errors import api_error
from app.face_capture import capture_media_type, receive_capture, upload_bytes
from app.face_engine import (
    MATCH,
    FaceEngine,
    analyze_face,
    cosine_similarity,
    get_face_engine,
    match_decision,
    open_embedding,
)
from app.face_pad import ATTACK, LIVE, PadEngine, assess_presentation, get_pad_engine
from app.identity_baseline import probe_slots
from app.identity_sources import DOCUMENT_RECHECK
from app.metrics import (
    IDENTITY_CHECK_DURATION,
    IDENTITY_CHECK_WAIT,
    IDENTITY_CHECKS_WAITING,
    record_identity_check,
)
from app.models import (
    ACTIVE_SESSION_STATUSES,
    ExamSession,
    FaceReference,
    FaceReferenceStatus,
    HybridIdentityAttempt,
    LocalIdentityConfirmation,
    SessionStatus,
)
from app.processing_policy import (
    HYBRID_IDENTITY,
    HYBRID_IDENTITY_PROBE,
    attempt_profile,
    policy_conflict,
    require_media_purpose,
)
from app.rate_limit import RateLimiter, get_rate_limiter
from app.schemas import LifecycleResponse
from app.session_lifecycle_api import publish_status
from app.timeutils import as_utc, utc_now

logger = logging.getLogger(__name__)

router = APIRouter(tags=["identity"])

VERIFIED = "VERIFIED"
RETRY = "RETRY"
MANUAL_REVIEW = "MANUAL_REVIEW"
UNAVAILABLE = "UNAVAILABLE"
# Пределы пробы (ADR-013 §5); окончательные значения — после испытаний PAD и DoS (HYB-07).
MAX_ATTEMPTS = 3
CHALLENGE_SECONDS = 120
CHALLENGES_PER_MINUTE = 10
CHALLENGE_HEADER = "x-identity-challenge"
# Студенты начинают экзамен одновременно. Проба ждёт свободного места, а не уходит сразу к
# сотруднику; ожидание и число ждущих проб (память: каждая до 2 МБ) ограничены.
SLOT_WAIT_SECONDS = 10.0
MAX_WAITING_PROBES = 64
# Источники эталона, которые сервер признаёт для допуска (их записывает HYB-03). Снимок самого
# студента (source = NULL) сюда не входит.
APPROVED_REFERENCE_SOURCES = frozenset({"IN_PERSON", "UNIVERSITY_REGISTRY"})

Outcome = Literal["VERIFIED", "RETRY", "MANUAL_REVIEW", "UNAVAILABLE"]


class ChallengeResponse(BaseModel):
    challenge: str
    expires_at: datetime
    attempts_left: int


class VerifyResponse(BaseModel):
    outcome: Outcome
    attempts_left: int
    # Квитанция допуска (идентификатор серверной записи проверки), только при VERIFIED.
    receipt_id: str | None = None
    status: str


class HybridAttemptView(BaseModel):
    id: str
    created_at: datetime
    used_at: datetime | None
    outcome: str | None
    reason: str | None
    policy_version: str
    algorithm_version: str | None
    pad_version: str | None
    admitted: bool


def hybrid_identity_step(session: ExamSession) -> None:
    """Проверка HYBRID — только для такой попытки и только на шаге проверки личности."""
    if attempt_profile(session) != HYBRID_IDENTITY:
        raise policy_conflict(["PROCESSING_PROFILE"])
    if session.status != SessionStatus.IDENTITY_CHECK:
        raise api_error(
            409, "SESSION_STATE_INVALID", "Identity is not being checked", status=session.status
        )


def challenge_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


async def approved_reference(
    db: AsyncSession, session: ExamSession
) -> tuple[FaceReference | None, str | None]:
    """Активный эталон студента этой организации из утверждённого источника, или причина."""
    reference = await db.scalar(
        select(FaceReference)
        .where(
            FaceReference.user_id == session.student_id,
            FaceReference.organization_id == session.organization_id,
            FaceReference.status == FaceReferenceStatus.ACTIVE,
        )
        .order_by(FaceReference.created_at.desc())
        .limit(1)
    )
    if reference is None or reference.source not in APPROVED_REFERENCE_SOURCES:
        return None, "NO_APPROVED_REFERENCE"
    return reference, None


async def unavailable_reason(
    db: AsyncSession,
    session: ExamSession,
    engine: FaceEngine | None,
    pad: PadEngine | None,
) -> tuple[tuple[float, ...] | None, str | None, str | None]:
    """Шаблон эталона и его id, если серверная проверка возможна; иначе причина (до пробы)."""
    if engine is None:
        return None, None, "ENGINE_UNAVAILABLE"
    if pad is None:
        return None, None, "PAD_UNAVAILABLE"
    reference, reason = await approved_reference(db, session)
    if reference is None:
        return None, None, reason
    template = open_embedding(reference.embedding_encrypted)
    if template is None or reference.model_version != engine.model_version:
        return None, None, "REFERENCE_INCOMPATIBLE"
    return template, reference.id, None


async def reference_active(db: AsyncSession, reference_id: str | None) -> bool:
    """Эталон, с которым сравнивали пробу, всё ещё действует (после блокировки попытки)."""
    status = await db.scalar(
        select(FaceReference.status).where(FaceReference.id == reference_id).with_for_update()
    )
    return status == FaceReferenceStatus.ACTIVE


async def used_attempts(db: AsyncSession, session_id: str) -> int:
    return int(
        await db.scalar(
            select(func.count(HybridIdentityAttempt.id)).where(
                HybridIdentityAttempt.session_id == session_id,
                HybridIdentityAttempt.used_at.is_not(None),
            )
        )
        or 0
    )


@router.post("/sessions/{session_id}/identity-hybrid/challenge", response_model=ChallengeResponse)
async def hybrid_challenge(
    session_id: str,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
    engine: FaceEngine | None = Depends(get_face_engine),
    pad: PadEngine | None = Depends(get_pad_engine),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> ChallengeResponse:
    session = await owned_session(db, session_id, principal, lock=True)
    hybrid_identity_step(session)
    require_media_purpose(session, HYBRID_IDENTITY_PROBE)
    await limit(limiter, f"identity-hybrid:{session.id}", CHALLENGES_PER_MINUTE, 60)
    used = await used_attempts(db, session.id)
    if used >= MAX_ATTEMPTS:
        raise api_error(
            409, "IDENTITY_ATTEMPTS_EXHAUSTED", "Identity is confirmed by a staff member now"
        )
    _, _, reason = await unavailable_reason(db, session, engine, pad)
    if reason is not None:
        # Пробу, которую нельзя проверить, не принимаем вовсе: сразу ручная процедура.
        raise api_error(
            409,
            "IDENTITY_SERVER_CHECK_UNAVAILABLE",
            "Identity is confirmed by a staff member",
            reason=reason,
        )
    token = secrets.token_urlsafe(32)
    now = utc_now()
    row = HybridIdentityAttempt(
        organization_id=session.organization_id,
        session_id=session.id,
        user_id=session.student_id,
        challenge_hash=challenge_hash(token),
        policy_version=session.policy_version or "",
        created_at=now,
        expires_at=now + timedelta(seconds=CHALLENGE_SECONDS),
    )
    db.add(row)
    await db.commit()
    return ChallengeResponse(
        challenge=token, expires_at=row.expires_at, attempts_left=MAX_ATTEMPTS - used
    )


def stored_result(
    attempt: HybridIdentityAttempt, session: ExamSession, used: int
) -> VerifyResponse:
    if attempt.outcome is None:
        raise api_error(409, "IDENTITY_VERIFICATION_IN_PROGRESS", "The probe is being checked")
    return VerifyResponse(
        outcome=attempt.outcome,  # type: ignore[arg-type]
        attempts_left=max(0, MAX_ATTEMPTS - used),
        receipt_id=attempt.id if attempt.admitted_session_id else None,
        status=str(session.status),
    )


class ProbeQueue:
    """Короткая очередь к общему пулу моделей в одном процессе API."""

    def __init__(self) -> None:
        self.waiting = 0

    async def enter(self, slots: BoundedSemaphore) -> bool:
        """True — место занято (освобождает вызывающий); False — очередь полна или истёк срок."""
        if slots.acquire(blocking=False):
            return True
        if self.waiting >= MAX_WAITING_PROBES:
            return False
        self.waiting += 1
        IDENTITY_CHECKS_WAITING.inc()
        try:
            deadline = time.monotonic() + SLOT_WAIT_SECONDS
            while time.monotonic() < deadline:
                await asyncio.sleep(0.05)
                if slots.acquire(blocking=False):
                    return True
            return False
        finally:
            self.waiting -= 1
            IDENTITY_CHECKS_WAITING.dec()


probe_queue = ProbeQueue()


async def assess(
    engine: FaceEngine, pad: PadEngine, template: tuple[float, ...], image: bytes
) -> tuple[str, str | None]:
    """Пригодность кадра → PAD → 1:1 с эталоном. Итог и причина, без сходства."""
    analysis = await analyze_face(engine, image)
    if analysis.embedding is None:
        return RETRY, analysis.problem or "NO_FACE"
    presentation = await assess_presentation(pad, image)
    if presentation.decision == ATTACK:
        # Подозрение на атаку предъявления — не доказательство: решает сотрудник.
        return MANUAL_REVIEW, "PAD_ATTACK_SUSPECTED"
    if presentation.decision != LIVE:
        return RETRY, "PAD_UNCERTAIN"
    if match_decision(cosine_similarity(analysis.embedding, template)) == MATCH:
        return VERIFIED, None
    return RETRY, "NO_MATCH"


@router.post("/sessions/{session_id}/identity-hybrid/verify", response_model=VerifyResponse)
async def hybrid_verify(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
    engine: FaceEngine | None = Depends(get_face_engine),
    pad: PadEngine | None = Depends(get_pad_engine),
) -> VerifyResponse:
    settings = get_settings()
    session = await owned_session(db, session_id, principal)
    token = request.headers.get(CHALLENGE_HEADER, "")
    attempt = None
    if token:
        attempt = await db.scalar(
            select(HybridIdentityAttempt).where(
                HybridIdentityAttempt.challenge_hash == challenge_hash(token),
                HybridIdentityAttempt.session_id == session.id,
                HybridIdentityAttempt.user_id == principal.user.id,
                HybridIdentityAttempt.organization_id == principal.organization_id,
            )
        )
    if attempt is None:
        raise api_error(422, "IDENTITY_CHALLENGE_INVALID", "Challenge is not valid")
    if attempt.used_at is not None:
        # Повтор того же запроса: то же решение, тело не читается.
        return stored_result(attempt, session, await used_attempts(db, session.id))
    hybrid_identity_step(session)
    require_media_purpose(session, HYBRID_IDENTITY_PROBE)
    if as_utc(attempt.expires_at) <= utc_now():
        raise api_error(422, "IDENTITY_CHALLENGE_EXPIRED", "Challenge has expired")
    media_type, content_length = capture_media_type(
        request, max_bytes=settings.identity_check_max_bytes
    )
    template, reference_id, reason = await unavailable_reason(db, session, engine, pad)
    # Challenge погашается до чтения тела: параллельный повтор получит сохранённое решение.
    claimed = await db.execute(
        update(HybridIdentityAttempt)
        .where(HybridIdentityAttempt.id == attempt.id, HybridIdentityAttempt.used_at.is_(None))
        .values(used_at=utc_now())
    )
    if claimed.rowcount != 1:
        await db.rollback()
        await db.refresh(attempt)
        return stored_result(attempt, session, await used_attempts(db, session.id))
    number = await used_attempts(db, session.id)
    # Соединение и транзакция не держатся, пока читается тело и работает модель.
    await db.commit()
    outcome: str
    if reason is not None:
        outcome = UNAVAILABLE
    else:
        try:
            upload = await receive_capture(
                request,
                size=content_length,
                media_type=media_type,
                declared_sha=request.headers.get("x-content-sha256", "").lower(),
            )
        except HTTPException:
            await record(
                db,
                principal,
                session_id,
                attempt.id,
                RETRY,
                "CAPTURE_INVALID",
                None,
                None,
                number=number,
                request=request,
            )
            raise
        slots = probe_slots()
        arrived = time.monotonic()
        entered = await probe_queue.enter(slots)
        IDENTITY_CHECK_WAIT.observe(time.monotonic() - arrived)
        if not entered:
            upload.close()
            outcome, reason = UNAVAILABLE, "BUSY"
        else:
            try:
                # unavailable_reason() вернул шаблон: движок и PAD есть.
                outcome, reason = await assess(engine, pad, template, upload_bytes(upload))  # type: ignore[arg-type]
            except Exception as exc:  # noqa: BLE001 — сбой модели не должен оставить пробу без итога
                # Только тип ошибки: текст исключения может содержать данные кадра.
                logger.error("hybrid identity check failed: %s", type(exc).__name__)
                outcome, reason = UNAVAILABLE, "ENGINE_ERROR"
            finally:
                slots.release()
                upload.close()
                IDENTITY_CHECK_DURATION.observe(time.monotonic() - arrived)
    return await record(
        db,
        principal,
        session_id,
        attempt.id,
        outcome,
        reason,
        engine.model_version if engine else None,
        getattr(pad, "version", None),
        number=number,
        request=request,
        reference_id=reference_id,
    )


async def record(
    db: AsyncSession,
    principal: Principal,
    session_id: str,
    attempt_id: str,
    outcome: str,
    reason: str | None,
    algorithm_version: str | None,
    pad_version: str | None,
    *,
    number: int | None = None,
    request: Request | None = None,
    reference_id: str | None = None,
) -> VerifyResponse:
    """Итог пробы и, при VERIFIED, допуск — в одной транзакции под блокировкой попытки."""
    session = await owned_session(db, session_id, principal, lock=True)
    # Пока работала модель, сотрудник мог подтвердить личность: без refresh остался бы статус,
    # прочитанный до commit (expire_on_commit=False), и появился бы второй допуск.
    await db.refresh(session, with_for_update=True)
    attempt = await db.get(
        HybridIdentityAttempt, attempt_id, with_for_update=True, populate_existing=True
    )
    if attempt is None:
        raise api_error(404, "NOT_FOUND", "Identity check not found")
    used = number if number is not None else await used_attempts(db, session.id)
    if outcome == VERIFIED and not await reference_active(db, reference_id):
        # Эталон отозвали или заменили, пока работала модель: сравнение больше ничего не значит.
        outcome, reason = UNAVAILABLE, "REFERENCE_REVOKED"
    if outcome == RETRY and used >= MAX_ATTEMPTS:
        # Попытки исчерпаны: дальше решает сотрудник, повторной пробы не будет.
        outcome = MANUAL_REVIEW
    attempt.outcome, attempt.reason = outcome, reason
    attempt.algorithm_version, attempt.pad_version = algorithm_version, pad_version
    admitted = (
        outcome == VERIFIED
        and attempt_profile(session) == HYBRID_IDENTITY
        and session.status == SessionStatus.IDENTITY_CHECK
    )
    if admitted:
        attempt.admitted_session_id = session.id
        session.status = SessionStatus.READY
        db.add(
            LocalIdentityConfirmation(
                organization_id=session.organization_id,
                session_id=session.id,
                user_id=session.student_id,
                method="SERVER_1TO1",
                enrollment_id=None,
                confirmed_by=None,
            )
        )
    add_audit_log(
        db,
        request=request,
        action="identity.hybrid_verified" if admitted else "identity.hybrid_attempt",
        object_type="exam_session",
        object_id=session.id,
        organization_id=session.organization_id,
        actor_id=session.student_id,
        new_values={
            "attempt_id": attempt.id,
            "outcome": outcome,
            "reason": reason,
            "policy_version": attempt.policy_version,
            "algorithm_version": algorithm_version,
            "pad_version": pad_version,
        },
    )
    await db.commit()
    record_identity_check(outcome, reason)
    if admitted:
        await publish_status(session, "student", "review")
    return VerifyResponse(
        outcome=outcome,  # type: ignore[arg-type]
        attempts_left=max(0, MAX_ATTEMPTS - used),
        receipt_id=attempt.id if admitted else None,
        status=str(session.status),
    )


@router.get("/sessions/{session_id}/identity-hybrid", response_model=list[HybridAttemptView])
async def hybrid_history(
    session_id: str,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> list[HybridAttemptView]:
    session = await authorize_session(db, principal, session_id)
    rows = await db.scalars(
        select(HybridIdentityAttempt)
        .where(
            HybridIdentityAttempt.session_id == session.id,
            HybridIdentityAttempt.organization_id == session.organization_id,
        )
        .order_by(HybridIdentityAttempt.created_at)
    )
    return [
        HybridAttemptView(
            id=row.id,
            created_at=row.created_at,
            used_at=row.used_at,
            outcome=row.outcome,
            reason=row.reason,
            policy_version=row.policy_version,
            algorithm_version=row.algorithm_version,
            pad_version=row.pad_version,
            admitted=row.admitted_session_id is not None,
        )
        for row in rows
    ]


@router.post("/sessions/{session_id}/identity-hybrid/in-person", response_model=LifecycleResponse)
async def hybrid_in_person(
    session_id: str,
    payload: InPersonConfirm,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> LifecycleResponse:
    """Утверждённая альтернатива: сотрудник проверил личность студента без передачи биометрии."""
    session = await authorize_session(db, principal, session_id, lock=True)
    hybrid_identity_step(session)
    if session.student_id == principal.user.id:
        raise api_error(403, "SELF_CONFIRMATION_FORBIDDEN", "Another employee must confirm")
    return await confirm_session(
        db,
        session,
        method="IN_PERSON",
        enrollment_id=None,
        confirmed_by=principal.user.id,
        request=request,
    )


class DocumentRecheckResponse(BaseModel):
    rechecked_at: datetime


@router.post(
    "/sessions/{session_id}/identity-hybrid/recheck", response_model=DocumentRecheckResponse
)
async def hybrid_document_recheck(
    session_id: str,
    payload: InPersonConfirm,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> DocumentRecheckResponse:
    """Сотрудник во время экзамена лично сверил документ: сверка на устройстве прервалась.

    Отметка не открывает медиа, не меняет допуск, риск, инциденты и статус попытки. Если за
    компьютером другой человек, отметку не ставят, а создают ручной инцидент.
    """
    session = await authorize_session(db, principal, session_id, lock=True)
    if attempt_profile(session) != HYBRID_IDENTITY:
        raise policy_conflict(["PROCESSING_PROFILE"])
    if session.status not in ACTIVE_SESSION_STATUSES:
        raise api_error(
            409, "SESSION_STATE_INVALID", "Attempt is not in progress", status=session.status
        )
    if session.student_id == principal.user.id:
        raise api_error(403, "SELF_CONFIRMATION_FORBIDDEN", "Another employee must confirm")
    now = utc_now()
    db.add(
        LocalIdentityConfirmation(
            organization_id=session.organization_id,
            session_id=session.id,
            user_id=session.student_id,
            method=DOCUMENT_RECHECK,
            enrollment_id=None,
            confirmed_by=principal.user.id,
            created_at=now,
        )
    )
    add_audit_log(
        db,
        request=request,
        action="identity.document_rechecked",
        object_type="exam_session",
        object_id=session.id,
        organization_id=session.organization_id,
        actor_id=principal.user.id,
        new_values={"method": DOCUMENT_RECHECK},
    )
    await db.commit()
    return DocumentRecheckResponse(rechecked_at=now)
