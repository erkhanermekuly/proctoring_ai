"""Эталон лица (ТЗ §12): съёмка при первом входе, сброс администратором, просмотр проверяющим.

- ``PUT /account/face-reference`` — студент снимает эталон один раз (доступно и до завершения
  настройки учётной записи). Нужны согласие на обработку биометрии (заголовок
  ``X-Face-Consent`` с текущей версией текста) и ровно одно лицо на снимке. Заменить эталон сам
  студент не может: иначе сверку перед экзаменом можно было бы обойти.
- ``POST /admin/users/{id}/face-reset`` (``users.manage``) — эталон отзывается, фото и шаблон
  удаляются; при следующем запросе студент снова снимает эталон.
- ``POST /sessions/{id}/identity-reference/download-url`` (``identity.review``) — эталон
  студента для сравнения со снимком перед экзаменом.
"""

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session
from app.broker import iso_z
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, current_principal, require_permission
from app.errors import api_error
from app.evidence_storage import EvidenceStorage, get_evidence_storage
from app.face_capture import (
    active_reference,
    analysis_error,
    capture_media_type,
    limit_face_captures,
    receive_capture,
    upload_bytes,
)
from app.face_engine import FaceEngine, analyze_face, get_face_engine, seal_embedding
from app.identity_rules import IDENTITY_MEDIA_TYPES, parse_identity_details
from app.media import issue_media_url
from app.metrics import record_evidence_upload, record_evidence_upload_failure
from app.models import FaceReference, FaceReferenceStatus, User, uuid_str
from app.processing_policy import require_server_media
from app.rate_limit import RateLimiter, get_rate_limiter
from app.schemas import EvidenceDownloadResponse, UserResponse
from app.schemas_accounts import FaceReferenceStatusResponse
from app.timeutils import utc_now
from app.user_admin_api import detailed_response, forbid_self, load_target

router = APIRouter(tags=["face-reference"])


def reference_status(
    principal: Principal, reference: FaceReference | None
) -> FaceReferenceStatusResponse:
    return FaceReferenceStatusResponse(
        enrolled=reference is not None,
        required=principal.face_required,
        enrolled_at=reference.created_at if reference is not None else None,
        consent_version=get_settings().face_consent_version,
    )


def may_enroll(principal: Principal) -> bool:
    return principal.face_required or "sessions.self" in principal.permissions


@router.get("/account/face-reference", response_model=FaceReferenceStatusResponse)
async def face_reference_status(
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
) -> FaceReferenceStatusResponse:
    return reference_status(principal, await active_reference(db, principal.user.id))


@router.put("/account/face-reference", response_model=FaceReferenceStatusResponse)
async def enroll_face_reference(
    request: Request,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
    engine: FaceEngine | None = Depends(get_face_engine),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> FaceReferenceStatusResponse:
    require_server_media(profile=principal.processing_profile)
    settings = get_settings()
    organization_id, user_id = principal.organization_id, principal.user.id
    if not may_enroll(principal):
        raise api_error(403, "FACE_ENROLLMENT_NOT_ALLOWED", "Face reference is not used for you")
    if await active_reference(db, user_id) is not None:
        raise api_error(409, "FACE_ALREADY_ENROLLED", "The reference photo is already saved")
    consent = request.headers.get("x-face-consent", "").strip()
    if consent != settings.face_consent_version:
        raise api_error(
            422,
            "FACE_CONSENT_REQUIRED",
            "Consent to biometric processing is required",
            consent_version=settings.face_consent_version,
        )
    if engine is None:
        raise api_error(503, "FACE_ENGINE_UNAVAILABLE", "Face recognition is unavailable")
    media_type, content_length = capture_media_type(
        request, max_bytes=settings.identity_check_max_bytes
    )
    details = parse_identity_details(request.headers.get("x-identity-details"))
    declared_sha = request.headers.get("x-content-sha256", "").lower()
    await limit_face_captures(limiter, user_id)
    await db.commit()
    upload = await receive_capture(
        request, size=content_length, media_type=media_type, declared_sha=declared_sha
    )
    try:
        analysis = await analyze_face(engine, upload_bytes(upload))
        if analysis.embedding is None:
            raise analysis_error(analysis)
        stream, actual_sha, received = upload.stream, upload.sha256, upload.size
        now = utc_now()
        reference_id = uuid_str()
        object_key = (
            f"tenant/{organization_id}/users/{user_id}/face-reference/"
            f"{reference_id}.{IDENTITY_MEDIA_TYPES[media_type]}"
        )
        # Строка регистрируется до записи объекта: зависший PENDING-объект удалит worker.
        db.add(
            FaceReference(
                id=reference_id,
                organization_id=organization_id,
                user_id=user_id,
                status=FaceReferenceStatus.PENDING,
                object_key=object_key,
                media_type=media_type,
                sha256=actual_sha,
                size_bytes=received,
                embedding_encrypted=seal_embedding(analysis.embedding),
                model_version=engine.model_version,
                consent_version=consent,
                details_json={
                    **(details or {}),
                    **analysis.details(),
                    "user_agent": request.headers.get("user-agent", "")[:300],
                },
                created_at=now,
            )
        )
        await db.commit()
        try:
            await run_in_threadpool(storage.put, object_key, stream, received, media_type)
        except Exception:  # noqa: BLE001 - PENDING-строку и объект уберёт worker
            record_evidence_upload_failure("storage_error")
            raise api_error(503, "STORAGE_UNAVAILABLE", "Object storage is unavailable") from None
    finally:
        upload.close()
    user = await db.scalar(select(User).where(User.id == user_id).with_for_update())
    reference = await db.get(FaceReference, reference_id, with_for_update=True)
    if user is None or reference is None:  # pragma: no cover - строки только что записаны
        raise api_error(409, "FACE_ENROLLMENT_CONFLICT", "Retry the request")
    if await active_reference(db, user_id) is not None:
        # Параллельная вкладка успела сохранить эталон: этот снимок не нужен.
        reference.status = FaceReferenceStatus.REVOKED
        reference.revoked_at = utc_now()
        reference.embedding_encrypted = None
        await db.commit()
        await run_in_threadpool(storage.remove, object_key)
        raise api_error(409, "FACE_ALREADY_ENROLLED", "The reference photo is already saved")
    reference.status = FaceReferenceStatus.ACTIVE
    user.face_enrolled_at = now
    add_audit_log(
        db,
        request=request,
        action="account.face_enrolled",
        object_type="user",
        organization_id=organization_id,
        actor_id=user_id,
        object_id=user_id,
        new_values={
            "face_reference_id": reference_id,
            "sha256": actual_sha,
            "model_version": engine.model_version,
            "consent_version": consent,
            "liveness": (details or {}).get("liveness"),
        },
    )
    await db.commit()
    record_evidence_upload("face_reference")
    return FaceReferenceStatusResponse(
        enrolled=True,
        required=principal.face_required,
        enrolled_at=now,
        consent_version=consent,
    )


@router.post("/admin/users/{user_id}/face-reset", response_model=UserResponse)
async def reset_face_reference(
    user_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("users.manage")),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
) -> UserResponse:
    """Сменилась внешность или эталон снят неудачно: студент снимет новый при следующем входе."""
    actor_id, organization_id = principal.user.id, principal.organization_id
    forbid_self(actor_id, user_id, "CANNOT_RESET_SELF")
    user = await load_target(db, organization_id, user_id)
    references = list(
        await db.scalars(
            select(FaceReference)
            .where(
                FaceReference.user_id == user.id,
                FaceReference.status.in_([FaceReferenceStatus.ACTIVE, FaceReferenceStatus.PENDING]),
            )
            .with_for_update()
        )
    )
    now = utc_now()
    for reference in references:
        reference.status = FaceReferenceStatus.REVOKED
        reference.revoked_at = now
        reference.revoked_by = actor_id
        reference.embedding_encrypted = None
    had_reference = user.face_enrolled_at is not None
    user.face_enrolled_at = None
    object_keys = [reference.object_key for reference in references if reference.object_key]
    add_audit_log(
        db,
        request=request,
        action="user.face_reset",
        object_type="user",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=user.id,
        old_values={"face_enrolled": had_reference},
        new_values={"face_enrolled": False, "revoked": [ref.id for ref in references]},
    )
    await db.commit()
    for object_key in object_keys:
        try:
            await run_in_threadpool(storage.remove, object_key)
        except Exception:  # noqa: BLE001 - строка уже отозвана; объект без строки не выдаётся
            record_evidence_upload_failure("storage_error")
    return await detailed_response(db, user)


@router.post(
    "/sessions/{session_id}/identity-reference/download-url",
    response_model=EvidenceDownloadResponse,
)
async def identity_reference_download_url(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("identity.review")),
    db: AsyncSession = Depends(get_db),
) -> EvidenceDownloadResponse:
    """Эталон студента сессии — для сравнения со снимком перед экзаменом."""
    settings = get_settings()
    session = await authorize_session(db, principal, session_id)
    require_server_media(session)
    reference = await active_reference(db, session.student_id)
    if reference is None or reference.object_key is None:
        raise api_error(404, "FACE_REFERENCE_NOT_FOUND", "The student has no reference photo")
    extension = IDENTITY_MEDIA_TYPES.get(reference.media_type, "jpg")
    url, expires_at = issue_media_url(
        object_key=reference.object_key,
        media_type=reference.media_type,
        filename=f"face-reference-{reference.id}.{extension}",
        organization_id=principal.organization_id,
        user_id=principal.user.id,
        kind="face_reference",
        ref_id=reference.id,
        ttl_seconds=settings.evidence_url_ttl_seconds,
    )
    add_audit_log(
        db,
        request=request,
        action="identity.reference_url_issued",
        object_type="face_reference",
        object_id=reference.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"session_id": session.id, "expires_at": iso_z(expires_at)},
    )
    await db.commit()
    return EvidenceDownloadResponse(url=url, expires_at=expires_at)
