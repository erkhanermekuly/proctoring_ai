"""Очная регистрация эталона лица сотрудником для HYBRID_IDENTITY (ADR-013, HYB-03).

Эталон с подтверждённым источником берётся из базы. Если его нет, преподаватель экзамена или
администратор (``identity.enroll``) один раз снимает лицо студента очно, сверив документ.
Студент даёт согласие на обработку биометрии здесь же.

- Область — попытка на шаге проверки личности: преподаватель работает только со своими
  экзаменами. Зарегистрировать самого себя нельзя.
- Подтверждённый эталон не перезаписывается: сначала его сбрасывает администратор
  (``POST /admin/users/{id}/face-reset``). Снимок, который студент сделал сам, заменяется.
- Фото не хранится, остаётся только зашифрованный шаблон. Сотруднику эталон не выдаётся.
- Регистрация не допускает к экзамену: допуск даёт проверка 1:1 или подтверждение сотрудником.
"""

from datetime import datetime

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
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
from app.hybrid_identity_api import APPROVED_REFERENCE_SOURCES, hybrid_identity_step
from app.metrics import record_evidence_upload_failure
from app.models import ExamSession, FaceReference, FaceReferenceStatus, User, uuid_str
from app.processing_policy import HYBRID_IDENTITY_PROBE, require_media_purpose
from app.rate_limit import RateLimiter, get_rate_limiter
from app.timeutils import utc_now

router = APIRouter(tags=["identity-hybrid"])

IN_PERSON = "IN_PERSON"


class HybridReferenceStatus(BaseModel):
    # Есть эталон с подтверждённым источником: регистрировать не нужно.
    approved: bool
    registered_at: datetime | None = None
    consent_version: str


def is_approved(reference: FaceReference | None) -> bool:
    return reference is not None and reference.source in APPROVED_REFERENCE_SOURCES


def reference_status(reference: FaceReference | None) -> HybridReferenceStatus:
    approved = is_approved(reference)
    return HybridReferenceStatus(
        approved=approved,
        registered_at=reference.created_at if approved and reference is not None else None,
        consent_version=get_settings().face_consent_version,
    )


def registration_step(session: ExamSession, principal: Principal) -> None:
    hybrid_identity_step(session)
    require_media_purpose(session, HYBRID_IDENTITY_PROBE)
    if session.student_id == principal.user.id:
        raise api_error(403, "SELF_CONFIRMATION_FORBIDDEN", "Another employee must register")


def already_registered():
    return api_error(409, "FACE_ALREADY_ENROLLED", "A confirmed reference is already registered")


@router.get(
    "/sessions/{session_id}/identity-hybrid/reference", response_model=HybridReferenceStatus
)
async def hybrid_reference_status(
    session_id: str,
    principal: Principal = Depends(require_permission("identity.enroll")),
    db: AsyncSession = Depends(get_db),
) -> HybridReferenceStatus:
    session = await authorize_session(db, principal, session_id)
    hybrid_identity_step(session)
    return reference_status(await active_reference(db, session.student_id))


@router.put(
    "/sessions/{session_id}/identity-hybrid/reference", response_model=HybridReferenceStatus
)
async def register_hybrid_reference(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("identity.enroll")),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
    engine: FaceEngine | None = Depends(get_face_engine),
    limiter: RateLimiter = Depends(get_rate_limiter),
) -> HybridReferenceStatus:
    settings = get_settings()
    actor_id = principal.user.id
    session = await authorize_session(db, principal, session_id)
    registration_step(session, principal)
    student_id = session.student_id
    if is_approved(await active_reference(db, student_id)):
        raise already_registered()
    if request.headers.get("x-document-checked", "").strip().lower() != "true":
        raise api_error(422, "DOCUMENT_CHECK_REQUIRED", "Check the student's document in person")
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
    await limit_face_captures(limiter, student_id)
    # Соединение не держится, пока читается тело и работает модель.
    await db.commit()
    upload = await receive_capture(
        request,
        size=content_length,
        media_type=media_type,
        declared_sha=request.headers.get("x-content-sha256", "").lower(),
    )
    try:
        analysis = await analyze_face(engine, upload_bytes(upload))
        sha256, size = upload.sha256, upload.size
    finally:
        upload.close()
    if analysis.embedding is None:
        raise analysis_error(analysis)

    # За время анализа попытка или эталон могли измениться: всё проверяется заново под
    # блокировкой попытки и студента, поэтому две регистрации не создадут два эталона.
    session = await authorize_session(db, principal, session_id, lock=True)
    await db.refresh(session, with_for_update=True)
    registration_step(session, principal)
    student = await db.scalar(select(User).where(User.id == student_id).with_for_update())
    previous = list(
        await db.scalars(
            select(FaceReference)
            .where(
                FaceReference.user_id == student_id,
                FaceReference.status.in_([FaceReferenceStatus.ACTIVE, FaceReferenceStatus.PENDING]),
            )
            .with_for_update()
            .execution_options(populate_existing=True)
        )
    )
    if student is None or any(is_approved(row) for row in previous):
        raise already_registered()
    now = utc_now()
    for row in previous:
        row.status = FaceReferenceStatus.REVOKED
        row.revoked_at = now
        row.revoked_by = actor_id
        row.embedding_encrypted = None
    reference = FaceReference(
        id=uuid_str(),
        organization_id=session.organization_id,
        user_id=student_id,
        status=FaceReferenceStatus.ACTIVE,
        object_key=None,
        media_type=media_type,
        sha256=sha256,
        size_bytes=size,
        embedding_encrypted=seal_embedding(analysis.embedding),
        model_version=engine.model_version,
        consent_version=consent,
        source=IN_PERSON,
        details_json={"registered_by": actor_id, "session_id": session.id},
        created_at=now,
    )
    db.add(reference)
    student.face_enrolled_at = now
    object_keys = [row.object_key for row in previous if row.object_key]
    add_audit_log(
        db,
        request=request,
        action="identity.reference_registered",
        object_type="user",
        object_id=student_id,
        organization_id=session.organization_id,
        actor_id=actor_id,
        new_values={
            "face_reference_id": reference.id,
            "session_id": session.id,
            "source": IN_PERSON,
            "document_checked": True,
            "consent_version": consent,
            "model_version": engine.model_version,
            "replaced": [row.id for row in previous],
        },
    )
    result = reference_status(reference)
    await db.commit()
    for object_key in object_keys:
        try:
            await run_in_threadpool(storage.remove, object_key)
        except Exception:  # noqa: BLE001 - строка уже отозвана; объект без строки не выдаётся
            record_evidence_upload_failure("storage_error")
    return result
