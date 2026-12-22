"""Проверка личности: снимок студента, сравнение с эталоном, решение проверяющего (ТЗ §12).

- Тело снимка читается без открытой транзакции; строка регистрируется до записи объекта
  (статус PENDING), поэтому объект никогда не остаётся без записи в БД: незавершённые
  PENDING-снимки удаляет worker.
- Сервер сравнивает снимок с эталоном лица студента (``app.face_engine``): совпадение —
  снимок сразу VERIFIED (проверяющий может отменить решение); несовпадение — снимок ждёт
  решения человека, а до старта экзамена сессия остаётся на шаге проверки (можно
  переснять); нет эталона или движка — прежний порядок: решение принимает человек.
- Заголовок ``X-Identity-Details`` (base64url JSON ≤ 2 КБ): liveness, quality, faces,
  confidence, model_version — результат локальных проверок браузера.
- Решение REJECTED имеет последствия: сессия до старта возвращается к проверке личности,
  идущей сессии приходит уведомление IDENTITY_RECAPTURE_REQUIRED и разрешается пересъёмка.
  Решение VERIFIED для сессии на шаге проверки переводит её в READY.
"""

from datetime import timedelta

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session, owned_session
from app.broker import iso_z, publish_session_event
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.evidence_storage import EvidenceStorage, get_evidence_storage
from app.face_capture import (
    capture_media_type,
    limit_face_captures,
    match_against_reference,
    receive_capture,
    upload_bytes,
)
from app.face_engine import (
    MATCH,
    MISMATCH,
    FaceEngine,
    analyze_face,
    cosine_similarity,
    get_face_engine,
    match_decision,
)
from app.identity_baseline import baseline_embedding, probe_slots
from app.identity_rules import (
    IDENTITY_MEDIA_TYPES,
    IDENTITY_PENDING,
    VISIBLE_STATUSES,
    ai_verified,
    capture_mode,
    check_response,
    face_decision,
    latest_check,
    parse_identity_details,
)
from app.identity_sources import ADMISSION_SOURCES
from app.media import issue_media_url
from app.metrics import record_evidence_upload, record_evidence_upload_failure
from app.models import (
    ACTIVE_SESSION_STATUSES,
    IdentityCheck,
    IdentityCheckStatus,
    LocalIdentityConfirmation,
    SessionStatus,
    uuid_str,
)
from app.processing_policy import require_server_media
from app.rate_limit import RateLimiter, get_rate_limiter, rate_limited_error
from app.schemas import (
    EvidenceDownloadResponse,
    IdentityCheckResponse,
    IdentityCheckReviewRequest,
    LifecycleResponse,
)
from app.schemas_proctoring import IdentityStatusResponse
from app.session_lifecycle_api import publish_status
from app.session_rules import (
    disabled_ai_event_types,
    disabled_monitoring_events,
    ensure_session_accepts_writes,
    lifecycle,
)
from app.timeutils import utc_now

router = APIRouter(tags=["identity"])


@router.put("/sessions/{session_id}/identity-check", response_model=LifecycleResponse)
async def identity_check(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
    engine: FaceEngine | None = Depends(get_face_engine),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> LifecycleResponse:
    """Снимок для проверки личности: сравнение с эталоном, файл — в закрытом хранилище."""
    settings = get_settings()
    organization_id, user_id = principal.organization_id, principal.user.id
    session = await owned_session(db, session_id, principal)
    require_server_media(session)
    capture_mode(session, await latest_check(db, session_id))
    media_type, content_length = capture_media_type(
        request, max_bytes=settings.identity_check_max_bytes
    )
    details = parse_identity_details(request.headers.get("x-identity-details"))
    declared_sha = request.headers.get("x-content-sha256", "").lower()
    exam_id = session.exam_id
    await limit_face_captures(limiter, user_id)
    # Соединение с БД возвращается в пул до чтения тела (медленный клиент не держит пул).
    await db.commit()
    upload = await receive_capture(
        request, size=content_length, media_type=media_type, declared_sha=declared_sha
    )
    try:
        match = await match_against_reference(db, engine, user_id, upload_bytes(upload))
    except BaseException:
        upload.close()
        raise
    stream, actual_sha, received = upload.stream, upload.sha256, upload.size
    now = utc_now()
    check_id = uuid_str()
    object_key = (
        f"tenant/{organization_id}/exam/{exam_id}/session/{session_id}/"
        f"{now:%Y/%m/%d}/identity/{check_id}.{IDENTITY_MEDIA_TYPES[media_type]}"
    )
    try:
        db.add(
            IdentityCheck(
                id=check_id,
                organization_id=organization_id,
                session_id=session_id,
                user_id=user_id,
                method="PHOTO",
                status=IDENTITY_PENDING,
                object_key=object_key,
                media_type=media_type,
                sha256=actual_sha,
                size_bytes=received,
                details_json={
                    **(details or {}),
                    "user_agent": request.headers.get("user-agent", "")[:300],
                    "face_match": match.details,
                },
                created_at=now,
                expires_at=now + timedelta(days=settings.identity_check_retention_days),
            )
        )
        await db.commit()
        try:
            await run_in_threadpool(storage.put, object_key, stream, received, media_type)
        except Exception:  # noqa: BLE001 - PENDING-строку и объект уберёт worker
            record_evidence_upload_failure("storage_error")
            raise api_error(503, "STORAGE_UNAVAILABLE", "Object storage is unavailable") from None
    finally:
        stream.close()
    session = await owned_session(db, session_id, principal, lock=True)
    check = await db.get(IdentityCheck, check_id, with_for_update=True)
    try:
        mode = capture_mode(session, await latest_check(db, session_id))
    except Exception:
        # Состояние сессии изменилось, пока шла загрузка: снимок не нужен.
        if check is not None:
            check.deleted_at = utc_now()
        await db.commit()
        await run_in_threadpool(storage.remove, object_key)
        raise
    if match.decision == MATCH:
        # Лицо совпало с эталоном: подтверждено без проверяющего (reviewed_by пуст).
        check.status = IdentityCheckStatus.VERIFIED
        check.reviewed_at = utc_now()
    else:
        check.status = IdentityCheckStatus.CAPTURED
    if mode == "initial" and match.decision != MISMATCH:
        session.status = SessionStatus.READY
    add_audit_log(
        db,
        request=request,
        action="session.identity_captured" if mode == "initial" else "session.identity_recaptured",
        object_type="exam_session",
        organization_id=organization_id,
        actor_id=user_id,
        object_id=session_id,
        new_values={
            "identity_check_id": check_id,
            "sha256": actual_sha,
            "details": details,
            "face_match": match.details,
        },
    )
    result = lifecycle(session)
    result.identity_decision = match.decision
    await db.commit()
    record_evidence_upload("identity")
    await publish_session_event(
        session_id,
        "identity.captured",
        {"check_id": check_id, "recapture": mode == "recapture", "decision": match.decision},
        audience="review",
    )
    return result


class IdentityProbeResponse(BaseModel):
    """Сверка кадра на экзамене: MATCH, MISMATCH, UNUSABLE (кадр не годится) или UNAVAILABLE."""

    decision: str
    similarity: float | None = None


@router.post("/sessions/{session_id}/identity-probe", response_model=IdentityProbeResponse)
async def identity_probe(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
    engine: FaceEngine | None = Depends(get_face_engine),
    storage: EvidenceStorage = Depends(get_evidence_storage),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> IdentityProbeResponse:
    """Сверка кадра камеры с эталоном лица во время экзамена (подмена экзаменуемого).

    Кадр нигде не сохраняется: хранится только решение клиента в виде события
    IDENTITY_MISMATCH, которое браузер отправляет при первом несовпадении.
    Кадр без единственного пригодного лица — UNUSABLE, а не ошибка: клиент его пропускает.
    """
    settings = get_settings()
    session = await owned_session(db, session_id, principal)
    require_server_media(session)
    if session.status not in ACTIVE_SESSION_STATUSES:
        raise api_error(
            409, "IDENTITY_PROBE_NOT_EXPECTED", "Session is not in progress", status=session.status
        )
    if "IDENTITY_MISMATCH" in (
        disabled_ai_event_types(session) | disabled_monitoring_events(session)
    ):
        raise api_error(
            409, "IDENTITY_PROBE_DISABLED", "Face analysis is disabled for this attempt"
        )
    ensure_session_accepts_writes(session, "Session is not accepting identity probes")
    media_type, content_length = capture_media_type(
        request, max_bytes=settings.identity_check_max_bytes
    )
    user_id = principal.user.id
    decision = await limiter.consume(
        f"identity-probe:{user_id}", settings.identity_probe_rate_limit_per_minute, 60
    )
    if decision.limited:
        raise rate_limited_error(decision.retry_after)
    await db.commit()
    upload = await receive_capture(
        request,
        size=content_length,
        media_type=media_type,
        declared_sha=request.headers.get("x-content-sha256", "").lower(),
    )
    slots = probe_slots()
    if not slots.acquire(blocking=False):
        upload.close()
        raise rate_limited_error(1)
    try:
        # После пересъёмки нельзя брать ранний отказ или неподтверждённую подмену.
        check = await latest_check(db, session_id)
        if (
            engine
            and check
            and check.user_id == user_id
            and check.organization_id == principal.organization_id
            and check.deleted_at is None
            and check.expires_at > utc_now()
            and (
                check.status == IdentityCheckStatus.VERIFIED
                or (
                    check.status == IdentityCheckStatus.CAPTURED
                    and face_decision(check) != MISMATCH
                )
            )
        ):
            check_id, key, digest, size = (
                check.id,
                check.object_key,
                check.sha256,
                check.size_bytes,
            )
            await db.commit()
            template = await baseline_embedding(
                storage, engine, session_id, user_id, check_id, key, digest, size
            )
            if template is None:
                return IdentityProbeResponse(decision="UNAVAILABLE")
            current = await analyze_face(engine, upload_bytes(upload))
            if current.embedding is None:
                return IdentityProbeResponse(decision="UNUSABLE")
            similarity = cosine_similarity(template, current.embedding)
            return IdentityProbeResponse(
                decision=match_decision(similarity), similarity=round(similarity, 4)
            )
        match = await match_against_reference(db, engine, user_id, upload_bytes(upload))
    except HTTPException as error:
        if error.status_code == 422:
            return IdentityProbeResponse(decision="UNUSABLE")
        raise
    finally:
        slots.release()
        upload.close()
    if match.decision not in (MATCH, MISMATCH):
        # При недоступности эталона или движка клиент повторяет сверку позже.
        return IdentityProbeResponse(decision="UNAVAILABLE")
    return IdentityProbeResponse(
        decision=match.decision, similarity=match.details.get("similarity")
    )


@router.get("/sessions/{session_id}/identity-checks", response_model=list[IdentityCheckResponse])
async def list_identity_checks(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> list[IdentityCheckResponse]:
    session = await authorize_session(db, principal, session_id)
    checks = list(
        await db.scalars(
            select(IdentityCheck)
            .where(
                IdentityCheck.session_id == session.id, IdentityCheck.status.in_(VISIBLE_STATUSES)
            )
            .order_by(IdentityCheck.created_at)
        )
    )
    add_audit_log(
        db,
        request=request,
        action="identity.listed",
        object_type="exam_session",
        object_id=session.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"count": len(checks)},
    )
    result = [check_response(check) for check in checks]
    await db.commit()
    return result


@router.post(
    "/sessions/{session_id}/identity-checks/{check_id}/download-url",
    response_model=EvidenceDownloadResponse,
)
async def identity_check_download_url(
    session_id: str,
    check_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> EvidenceDownloadResponse:
    settings = get_settings()
    session = await authorize_session(db, principal, session_id)
    require_server_media(session)
    check = await db.scalar(
        select(IdentityCheck).where(
            IdentityCheck.id == check_id,
            IdentityCheck.session_id == session.id,
            IdentityCheck.status.in_(VISIBLE_STATUSES),
            IdentityCheck.deleted_at.is_(None),
        )
    )
    if check is None:
        raise api_error(404, "IDENTITY_CHECK_NOT_FOUND", "Identity check not found")
    url, expires_at = issue_media_url(
        object_key=check.object_key,
        media_type=check.media_type,
        filename=f"identity-{check.id}.{IDENTITY_MEDIA_TYPES.get(check.media_type, 'jpg')}",
        organization_id=principal.organization_id,
        user_id=principal.user.id,
        kind="identity",
        ref_id=check.id,
        ttl_seconds=settings.evidence_url_ttl_seconds,
    )
    add_audit_log(
        db,
        request=request,
        action="identity.download_url_issued",
        object_type="identity_check",
        object_id=check.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"expires_at": iso_z(expires_at)},
    )
    await db.commit()
    return EvidenceDownloadResponse(url=url, expires_at=expires_at)


@router.post(
    "/sessions/{session_id}/identity-checks/{check_id}/review",
    response_model=IdentityCheckResponse,
)
async def review_identity_check(
    session_id: str,
    check_id: str,
    payload: IdentityCheckReviewRequest,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> IdentityCheckResponse:
    organization_id, reviewer_id = principal.organization_id, principal.user.id
    session = await authorize_session(db, principal, session_id, lock=True)
    check = await db.scalar(
        select(IdentityCheck)
        .where(
            IdentityCheck.id == check_id,
            IdentityCheck.session_id == session.id,
            IdentityCheck.status.in_(VISIBLE_STATUSES),
        )
        .with_for_update()
    )
    if check is None:
        raise api_error(404, "IDENTITY_CHECK_NOT_FOUND", "Identity check not found")
    if check.deleted_at is not None:
        raise api_error(409, "IDENTITY_CHECK_DELETED", "Capture was removed by retention")
    # Решение ИИ (совпадение с эталоном) проверяющий может пересмотреть; решение человека — нет.
    if check.status != IdentityCheckStatus.CAPTURED and not ai_verified(check):
        raise api_error(
            409, "IDENTITY_ALREADY_REVIEWED", "Capture was already reviewed", status=check.status
        )
    previous_check_status = check.status
    rationale = payload.rationale.strip()
    now = utc_now()
    check.status = (
        IdentityCheckStatus.VERIFIED
        if payload.decision == "VERIFIED"
        else IdentityCheckStatus.REJECTED
    )
    check.reviewed_by = reviewer_id
    check.reviewed_at = now
    check.details_json = {
        **(check.details_json or {}),
        "review": {"decision": payload.decision, "rationale": rationale},
    }
    previous_session_status = session.status
    notify_student = False
    if check.status == IdentityCheckStatus.REJECTED:
        if session.status == SessionStatus.READY:
            # До старта экзамена нужна новая съёмка: сессия возвращается к шагу проверки.
            session.status = SessionStatus.IDENTITY_CHECK
        notify_student = session.status in ACTIVE_SESSION_STATUSES
    elif session.status == SessionStatus.IDENTITY_CHECK:
        # Лицо не совпало с эталоном, но проверяющий подтвердил личность: можно начинать.
        session.status = SessionStatus.READY
    add_audit_log(
        db,
        request=request,
        action="identity.reviewed",
        object_type="identity_check",
        object_id=check.id,
        organization_id=organization_id,
        actor_id=reviewer_id,
        old_values={
            "status": previous_check_status,
            "session_status": previous_session_status,
        },
        new_values={
            "status": check.status,
            "rationale": rationale,
            "session_status": session.status,
        },
    )
    result = check_response(check)
    status_changed = session.status != previous_session_status
    await db.commit()
    if status_changed:
        await publish_status(session, "student", "review")
    await publish_session_event(
        session_id,
        "identity.reviewed",
        {"check_id": check_id, "status": result.status},
        audience="review",
    )
    if notify_student:
        await publish_session_event(
            session_id,
            "session.notice",
            {"code": "IDENTITY_RECAPTURE_REQUIRED"},
            audience="student",
        )
    return result


@router.get("/me/sessions/{session_id}/identity-status", response_model=IdentityStatusResponse)
async def my_identity_status(
    session_id: str,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> IdentityStatusResponse:
    """Нужна ли повторная съёмка (после перезагрузки страницы WS-уведомление теряется)."""
    session = await owned_session(db, session_id, principal)
    latest = await latest_check(db, session.id)
    status = latest.status if latest is not None else "NONE"
    recapture = status == IdentityCheckStatus.REJECTED and session.status in {
        *ACTIVE_SESSION_STATUSES,
        SessionStatus.IDENTITY_CHECK,
    }
    return IdentityStatusResponse(
        status=status,
        check_id=latest.id if latest is not None else None,
        recapture_required=recapture,
        reviewed_at=latest.reviewed_at if latest is not None else None,
        decision=face_decision(latest) if latest is not None else None,
        session_status=session.status,
        confirmation_method=await db.scalar(
            select(LocalIdentityConfirmation.method)
            .where(
                LocalIdentityConfirmation.session_id == session.id,
                # Повторная сверка документа не меняет способ допуска.
                LocalIdentityConfirmation.method.in_(ADMISSION_SOURCES),
            )
            .order_by(LocalIdentityConfirmation.created_at.desc())
            .limit(1)
        ),
    )
