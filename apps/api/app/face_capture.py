"""Приём снимка лица и сравнение с эталоном: общие шаги эталона (/account/face-reference)
и проверки личности перед экзаменом (/sessions/{id}/identity-check)."""

from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.errors import api_error
from app.face_engine import (
    FACE_TOO_SMALL,
    IMAGE_INVALID,
    MANUAL_REVIEW,
    MULTIPLE_FACES,
    NO_FACE,
    FaceAnalysis,
    FaceEngine,
    analyze_face,
    cosine_similarity,
    match_decision,
    open_embedding,
)
from app.identity_rules import IDENTITY_MEDIA_TYPES, image_signature_ok
from app.metrics import record_evidence_upload_failure
from app.models import FaceReference, FaceReferenceStatus
from app.rate_limit import RateLimiter, rate_limited_error
from app.upload_stream import SpooledUpload, spool_request_body

PROBLEM_ERRORS = {
    NO_FACE: ("FACE_NOT_FOUND", "No face was found in the photo"),
    MULTIPLE_FACES: ("FACE_MULTIPLE", "More than one face is in the photo"),
    FACE_TOO_SMALL: ("FACE_TOO_SMALL", "The face is too small; move closer to the camera"),
    IMAGE_INVALID: ("FACE_IMAGE_INVALID", "The photo could not be decoded"),
}


def capture_failure(reason: str, status_code: int, code: str, message: str) -> HTTPException:
    record_evidence_upload_failure(reason)
    return api_error(status_code, code, message)


def capture_media_type(request: Request, *, max_bytes: int) -> tuple[str, int]:
    """Content-Type (JPEG/PNG) и Content-Length снимка — до чтения тела."""
    media_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if media_type not in IDENTITY_MEDIA_TYPES:
        raise api_error(415, "IDENTITY_CAPTURE_FORMAT", "Identity capture must be JPEG or PNG")
    try:
        content_length = int(request.headers.get("content-length", ""))
    except ValueError:
        raise api_error(411, "CONTENT_LENGTH_REQUIRED", "Content-Length is required") from None
    if content_length <= 0 or content_length > max_bytes:
        raise api_error(413, "IDENTITY_CAPTURE_TOO_LARGE", "Identity capture exceeds size limit")
    return media_type, content_length


async def receive_capture(
    request: Request, *, size: int, media_type: str, declared_sha: str
) -> SpooledUpload:
    upload = await spool_request_body(
        request,
        max_size=size,
        memory_limit=size,
        too_large=lambda: capture_failure(
            "too_large", 413, "IDENTITY_CAPTURE_TOO_LARGE", "Capture exceeds declared size"
        ),
    )
    if upload.size != size or (declared_sha and declared_sha != upload.sha256):
        upload.close()
        raise capture_failure(
            "checksum_mismatch", 422, "IDENTITY_CAPTURE_INTEGRITY", "Capture integrity check failed"
        )
    if not image_signature_ok(media_type, upload.head):
        upload.close()
        raise capture_failure(
            "invalid_media", 415, "IDENTITY_CAPTURE_FORMAT", "Capture is not a JPEG/PNG image"
        )
    return upload


def upload_bytes(upload: SpooledUpload) -> bytes:
    """Снимок ≤ 2 МБ целиком в памяти (SpooledTemporaryFile), поток возвращается в начало."""
    data = upload.stream.read()
    upload.stream.seek(0)
    return data


def analysis_error(analysis: FaceAnalysis) -> HTTPException:
    code, message = PROBLEM_ERRORS.get(analysis.problem or "", ("FACE_NOT_FOUND", "No face"))
    return api_error(422, code, message, faces=analysis.faces)


async def limit_face_captures(limiter: RateLimiter, user_id: str) -> None:
    decision = await limiter.consume(
        f"face-capture:{user_id}", get_settings().face_capture_rate_limit_per_minute, 60
    )
    if decision.limited:
        raise rate_limited_error(decision.retry_after)


async def active_reference(
    db: AsyncSession, user_id: str, *, lock: bool = False
) -> FaceReference | None:
    statement = select(FaceReference).where(
        FaceReference.user_id == user_id, FaceReference.status == FaceReferenceStatus.ACTIVE
    )
    if lock:
        statement = statement.with_for_update()
    return await db.scalar(statement.order_by(FaceReference.created_at.desc()).limit(1))


@dataclass(frozen=True)
class FaceMatch:
    decision: str
    details: dict[str, Any]


async def match_against_reference(
    db: AsyncSession, engine: FaceEngine | None, user_id: str, image: bytes
) -> FaceMatch:
    """Сравнение снимка с эталоном. Нет эталона или движка — решение за человеком.

    Снимок без лица, с несколькими лицами или слишком мелким лицом — 422 (не сохраняется):
    студент сразу переснимает, проверяющему не приходит заведомо бесполезный снимок.
    """
    reference = await active_reference(db, user_id)
    if reference is None:
        return FaceMatch(MANUAL_REVIEW, {"decision": MANUAL_REVIEW, "reason": "NO_REFERENCE"})
    if engine is None:
        return FaceMatch(MANUAL_REVIEW, {"decision": MANUAL_REVIEW, "reason": "ENGINE_UNAVAILABLE"})
    template = open_embedding(reference.embedding_encrypted)
    if template is None or reference.model_version != engine.model_version:
        return FaceMatch(
            MANUAL_REVIEW, {"decision": MANUAL_REVIEW, "reason": "REFERENCE_INCOMPATIBLE"}
        )
    reference_id = reference.id
    # Соединение не держится во время анализа (CPU, до сотен миллисекунд в очереди).
    await db.commit()
    analysis = await analyze_face(engine, image)
    if analysis.embedding is None:
        raise analysis_error(analysis)
    similarity = cosine_similarity(analysis.embedding, template)
    decision = match_decision(similarity)
    return FaceMatch(
        decision,
        {
            "decision": decision,
            "similarity": round(similarity, 4),
            "threshold": get_settings().face_match_threshold,
            "model_version": engine.model_version,
            "reference_id": reference_id,
            **analysis.details(),
        },
    )
