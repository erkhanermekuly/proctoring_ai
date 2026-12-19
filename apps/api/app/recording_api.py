"""Полная запись попытки: фрагменты камеры (и микрофона) по ≤ 2 мин, по порядку segment_index.

По умолчанию выключена (SESSION_RECORDING_ENABLED=false): записываются только клипы инцидентов
(app/evidence_api.py, ADR-002), чтобы не заполнять базу и хранилище целыми попытками.

Фрагмент — строка evidence_artifacts с kind=RECORDING: срок хранения, удаление (retention),
хранилище, загрузка содержимого (PUT /sessions/{id}/evidence/{eid}/content) и ссылка просмотра
(POST /sessions/{id}/evidence/{eid}/download-url) — общие с клипами событий. Здесь только
регистрация фрагмента студентом и список фрагментов для проверяющего (экран «Разбор сессий»).
"""

from datetime import timedelta

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session, owned_session
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.evidence_rules import (
    ensure_evidence_accepted,
    ensure_session_storage_quota,
    evidence_object_key,
)
from app.models import EvidenceArtifact, EvidenceKind, EvidenceStatus, uuid_str
from app.processing_policy import require_server_media
from app.schemas import EvidenceResponse, RecordingSegmentCreateRequest
from app.session_rules import snapshot_retention_days
from app.timeutils import as_utc, utc_now

router = APIRouter(tags=["evidence"])


def _same_segment(
    existing: EvidenceArtifact, payload: RecordingSegmentCreateRequest
) -> EvidenceArtifact:
    if existing.sha256 != payload.sha256 or existing.size_bytes != payload.size_bytes:
        raise api_error(409, "EVIDENCE_IDEMPOTENCY_MISMATCH", "Idempotency key payload mismatch")
    return existing


@router.post(
    "/sessions/{session_id}/recording",
    response_model=EvidenceResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_recording_segment(
    session_id: str,
    payload: RecordingSegmentCreateRequest,
    response: Response,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> EvidenceArtifact:
    """Регистрирует фрагмент; содержимое — PUT /sessions/{id}/evidence/{eid}/content."""
    settings = get_settings()
    session = await owned_session(db, session_id, principal)
    require_server_media(session)
    # Только инциденты (ADR-002): полная запись должна быть включена и в снимке попытки, и на
    # сервере сейчас — выключение останавливает запись идущих попыток, клиент удаляет фрагмент.
    if not settings.session_recording_enabled or not (session.policy_snapshot or {}).get(
        "full_recording"
    ):
        raise api_error(409, "RECORDING_DISABLED", "Full recording is off for this attempt")
    ensure_evidence_accepted(session, payload.started_at)
    if payload.size_bytes > settings.evidence_max_bytes:
        raise api_error(413, "EVIDENCE_TOO_LARGE", "Evidence exceeds configured size limit")
    lookup = select(EvidenceArtifact).where(
        EvidenceArtifact.session_id == session_id,
        EvidenceArtifact.idempotency_key == payload.idempotency_key,
    )
    existing = await db.scalar(lookup)
    if existing is not None:
        response.status_code = status.HTTP_200_OK
        return _same_segment(existing, payload)
    await ensure_session_storage_quota(db, session_id, payload.size_bytes)
    now = utc_now()
    artifact_id = uuid_str()
    artifact = EvidenceArtifact(
        id=artifact_id,
        organization_id=principal.organization_id,
        session_id=session_id,
        idempotency_key=payload.idempotency_key,
        object_key=evidence_object_key(
            organization_id=principal.organization_id,
            exam_id=session.exam_id,
            session_id=session_id,
            incident_id="recording",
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
        trigger_event_ids=[],
        kind=EvidenceKind.RECORDING,
        segment_index=payload.segment_index,
        created_at=now,
        expires_at=now + timedelta(days=snapshot_retention_days(session)),
    )
    db.add(artifact)
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        duplicate = await db.scalar(lookup)
        if duplicate is not None:
            response.status_code = status.HTTP_200_OK
            return _same_segment(duplicate, payload)
        raise api_error(409, "EVIDENCE_CONFLICT", "Evidence already exists") from None
    return artifact


@router.get("/sessions/{session_id}/recording", response_model=list[EvidenceResponse])
async def list_recording(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> list[EvidenceArtifact]:
    """Загруженные фрагменты полной записи попытки по времени."""
    session = await authorize_session(db, principal, session_id)
    segments = list(
        await db.scalars(
            select(EvidenceArtifact)
            .where(
                EvidenceArtifact.session_id == session.id,
                EvidenceArtifact.kind == EvidenceKind.RECORDING,
                EvidenceArtifact.status == EvidenceStatus.AVAILABLE,
            )
            .order_by(EvidenceArtifact.started_at, EvidenceArtifact.segment_index)
        )
    )
    add_audit_log(
        db,
        request=request,
        action="evidence.recording_listed",
        object_type="exam_session",
        object_id=session.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"count": len(segments)},
    )
    await db.commit()
    return segments
