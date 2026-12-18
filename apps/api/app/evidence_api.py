"""Evidence: регистрация клипа, потоковая загрузка содержимого, список и ссылки просмотра.

- Тело загрузки читается БЕЗ открытой транзакции и блокировок: медленный клиент не держит
  соединение пула (сначала дешёвые проверки и commit, затем поток во временный файл с
  проверкой размера, SHA-256 и сигнатуры контейнера, затем короткая транзакция).
- Клипы, снятые до сдачи, принимаются ещё LATE_UPLOAD_WINDOW после submitted_at (очередь
  повторов после reconnect не теряет доказательства).
- Срок хранения — из снимка политики сессии (retention_days), ключ объекта — по ТЗ §21.
"""

from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session, owned_session
from app.broker import iso_z
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.evidence_rules import (
    container_signature_ok,
    ensure_evidence_accepted,
    ensure_session_storage_quota,
    evidence_object_key,
    extension_for,
    resolve_trigger_events,
)
from app.evidence_storage import EvidenceStorage, get_evidence_storage
from app.media import issue_media_url
from app.metrics import record_evidence_upload, record_evidence_upload_failure
from app.models import (
    EvidenceArtifact,
    EvidenceKind,
    EvidenceStatus,
    IncidentEvent,
    uuid_str,
)
from app.processing_policy import require_server_media
from app.schemas import (
    EvidenceCreateRequest,
    EvidenceDownloadResponse,
    EvidenceResponse,
)
from app.session_rules import snapshot_retention_days
from app.timeutils import as_utc, utc_now
from app.upload_stream import SpooledUpload, spool_request_body

router = APIRouter(tags=["evidence"])
SPOOL_MEMORY_BYTES = 8 * 1024 * 1024


@router.post(
    "/sessions/{session_id}/evidence",
    response_model=EvidenceResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_evidence(
    session_id: str,
    payload: EvidenceCreateRequest,
    response: Response,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> EvidenceArtifact:
    settings = get_settings()
    organization_id = principal.organization_id
    session = await owned_session(db, session_id, principal)
    require_server_media(session)
    ensure_evidence_accepted(session, payload.started_at)
    if payload.size_bytes > settings.evidence_max_bytes:
        raise api_error(413, "EVIDENCE_TOO_LARGE", "Evidence exceeds configured size limit")
    existing = await db.scalar(
        select(EvidenceArtifact).where(
            EvidenceArtifact.session_id == session_id,
            EvidenceArtifact.idempotency_key == payload.idempotency_key,
        )
    )
    if existing is not None:
        if existing.sha256 != payload.sha256 or existing.size_bytes != payload.size_bytes:
            raise api_error(
                409, "EVIDENCE_IDEMPOTENCY_MISMATCH", "Idempotency key payload mismatch"
            )
        response.status_code = status.HTTP_200_OK
        return existing
    await ensure_session_storage_quota(db, session_id, payload.size_bytes)
    trigger_ids = await resolve_trigger_events(db, session_id, payload.trigger_event_ids)
    incident_id = await db.scalar(
        select(IncidentEvent.incident_id).where(IncidentEvent.event_id.in_(trigger_ids)).limit(1)
    )
    now = utc_now()
    artifact_id = uuid_str()
    artifact = EvidenceArtifact(
        id=artifact_id,
        organization_id=organization_id,
        session_id=session_id,
        idempotency_key=payload.idempotency_key,
        object_key=evidence_object_key(
            organization_id=organization_id,
            exam_id=session.exam_id,
            session_id=session_id,
            incident_id=incident_id,
            artifact_id=artifact_id,
            media_type=payload.media_type,
            at=as_utc(payload.started_at),
        ),
        media_type=payload.media_type,
        codec=payload.codec,
        sha256=payload.sha256,
        size_bytes=payload.size_bytes,
        duration_ms=payload.duration_ms,
        started_at=as_utc(payload.started_at),
        ended_at=as_utc(payload.ended_at),
        trigger_event_ids=trigger_ids,
        created_at=now,
        expires_at=now + timedelta(days=snapshot_retention_days(session)),
    )
    db.add(artifact)
    try:
        await db.commit()
    except IntegrityError:
        # После rollback ORM-объекты истекли: дальше — только локальные значения.
        await db.rollback()
        duplicate = await db.scalar(
            select(EvidenceArtifact).where(
                EvidenceArtifact.session_id == session_id,
                EvidenceArtifact.idempotency_key == payload.idempotency_key,
            )
        )
        if duplicate is not None:
            response.status_code = status.HTTP_200_OK
            return duplicate
        raise api_error(409, "EVIDENCE_CONFLICT", "Evidence already exists") from None
    return artifact


async def _receive_clip(
    request: Request, *, size: int, sha256: str, media_type: str
) -> SpooledUpload:
    upload = await spool_request_body(
        request,
        max_size=size,
        memory_limit=SPOOL_MEMORY_BYTES,
        too_large=lambda: _failure(
            "too_large", 413, "EVIDENCE_SIZE_MISMATCH", "Evidence exceeds declared size"
        ),
    )
    if upload.size != size or upload.sha256 != sha256:
        upload.close()
        raise _failure(
            "checksum_mismatch", 422, "EVIDENCE_INTEGRITY_FAILED", "Evidence integrity check failed"
        )
    if not container_signature_ok(media_type, upload.head):
        upload.close()
        raise _failure(
            "invalid_media", 415, "EVIDENCE_FORMAT_INVALID", "Content is not a WebM/MP4 container"
        )
    return upload


def _failure(reason: str, status_code: int, code: str, message: str) -> HTTPException:
    record_evidence_upload_failure(reason)
    return api_error(status_code, code, message)


@router.put("/sessions/{session_id}/evidence/{evidence_id}/content", status_code=204)
async def upload_evidence_content(
    session_id: str,
    evidence_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
) -> Response:
    organization_id = principal.organization_id
    actor_id = principal.user.id
    session = await owned_session(db, session_id, principal)
    require_server_media(session)
    artifact = await db.scalar(
        select(EvidenceArtifact).where(
            EvidenceArtifact.id == evidence_id,
            EvidenceArtifact.session_id == session_id,
            EvidenceArtifact.organization_id == organization_id,
        )
    )
    if artifact is None:
        raise api_error(404, "EVIDENCE_NOT_FOUND", "Evidence not found")
    if artifact.status == EvidenceStatus.AVAILABLE:
        return Response(status_code=204)
    if artifact.status == EvidenceStatus.DELETED:
        raise api_error(409, "EVIDENCE_DELETED", "Evidence was removed by retention")
    ensure_evidence_accepted(session, artifact.started_at)
    try:
        content_length = int(request.headers.get("content-length", ""))
    except ValueError:
        raise api_error(411, "CONTENT_LENGTH_REQUIRED", "Content-Length is required") from None
    if content_length != artifact.size_bytes:
        raise api_error(422, "EVIDENCE_SIZE_MISMATCH", "Content length does not match evidence")
    object_key, media_type = artifact.object_key, artifact.media_type
    size, sha256 = artifact.size_bytes, artifact.sha256
    # Конец читающей транзакции: соединение возвращается в пул до чтения тела.
    await db.commit()
    upload = await _receive_clip(request, size=size, sha256=sha256, media_type=media_type)
    try:
        await run_in_threadpool(storage.put, object_key, upload.stream, size, media_type)
    except Exception:  # noqa: BLE001 - клиент повторит загрузку, строка остаётся PENDING
        raise _failure(
            "storage_error", 503, "STORAGE_UNAVAILABLE", "Object storage is unavailable"
        ) from None
    finally:
        upload.close()
    locked = await db.scalar(
        select(EvidenceArtifact)
        .where(EvidenceArtifact.id == evidence_id, EvidenceArtifact.session_id == session_id)
        .with_for_update()
    )
    if locked is None or locked.status == EvidenceStatus.DELETED:
        raise api_error(409, "EVIDENCE_DELETED", "Evidence was removed by retention")
    if locked.status != EvidenceStatus.AVAILABLE:
        locked.status = EvidenceStatus.AVAILABLE
        locked.uploaded_at = utc_now()
        add_audit_log(
            db,
            request=request,
            action="evidence.uploaded",
            object_type="evidence",
            object_id=evidence_id,
            organization_id=organization_id,
            actor_id=actor_id,
            new_values={"sha256": sha256, "size_bytes": size},
        )
    await db.commit()
    record_evidence_upload("evidence")
    return Response(status_code=204)


@router.get("/sessions/{session_id}/evidence", response_model=list[EvidenceResponse])
async def list_evidence(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> list[EvidenceArtifact]:
    session = await authorize_session(db, principal, session_id)
    artifacts = list(
        await db.scalars(
            select(EvidenceArtifact)
            .where(
                EvidenceArtifact.session_id == session.id,
                EvidenceArtifact.status != EvidenceStatus.DELETED,
                EvidenceArtifact.kind == EvidenceKind.CLIP,
            )
            .order_by(EvidenceArtifact.started_at)
        )
    )
    add_audit_log(
        db,
        request=request,
        action="evidence.listed",
        object_type="exam_session",
        object_id=session.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"count": len(artifacts)},
    )
    await db.commit()
    return artifacts


def evidence_media_url(
    artifact: EvidenceArtifact, *, organization_id: str, user_id: str
) -> tuple[str, datetime]:
    """Ссылка на тот же origin: /api/v1/media/<token> (MinIO наружу не публикуется)."""
    return issue_media_url(
        object_key=artifact.object_key,
        media_type=artifact.media_type,
        filename=f"evidence-{artifact.id}.{extension_for(artifact.media_type)}",
        organization_id=organization_id,
        user_id=user_id,
        kind="evidence",
        ref_id=artifact.id,
        ttl_seconds=get_settings().evidence_url_ttl_seconds,
    )


@router.post(
    "/sessions/{session_id}/evidence/{evidence_id}/download-url",
    response_model=EvidenceDownloadResponse,
)
async def create_evidence_download_url(
    session_id: str,
    evidence_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> EvidenceDownloadResponse:
    session = await authorize_session(db, principal, session_id)
    require_server_media(session)
    artifact = await db.scalar(
        select(EvidenceArtifact).where(
            EvidenceArtifact.id == evidence_id,
            EvidenceArtifact.session_id == session.id,
            EvidenceArtifact.status == EvidenceStatus.AVAILABLE,
        )
    )
    if artifact is None:
        raise api_error(404, "EVIDENCE_NOT_AVAILABLE", "Evidence is not available")
    url, expires_at = evidence_media_url(
        artifact, organization_id=principal.organization_id, user_id=principal.user.id
    )
    add_audit_log(
        db,
        request=request,
        action="evidence.download_url_issued",
        object_type="evidence",
        object_id=artifact.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"expires_at": iso_z(expires_at)},
    )
    await db.commit()
    return EvidenceDownloadResponse(url=url, expires_at=expires_at)
