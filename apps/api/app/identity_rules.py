"""Правила проверки личности: сигнатуры снимков, детали клиента, режим съёмки, ответы."""

import base64
import binascii
import json

from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.errors import api_error
from app.models import (
    ACTIVE_SESSION_STATUSES,
    ExamSession,
    IdentityCheck,
    IdentityCheckStatus,
    SessionStatus,
)
from app.schemas import IdentityCheckResponse
from app.schemas_proctoring import IdentityCaptureDetails

IDENTITY_MEDIA_TYPES = {"image/jpeg": "jpg", "image/png": "png"}
# Строка регистрируется до записи объекта; PENDING-снимки без завершения удаляет worker.
IDENTITY_PENDING = "PENDING"
VISIBLE_STATUSES = (
    IdentityCheckStatus.CAPTURED,
    IdentityCheckStatus.VERIFIED,
    IdentityCheckStatus.REJECTED,
)
DETAILS_MAX_BYTES = 2048


def image_signature_ok(media_type: str, head: bytes) -> bool:
    if media_type == "image/jpeg":
        return head[:3] == b"\xff\xd8\xff"
    return head[:8] == b"\x89PNG\r\n\x1a\n"


def parse_identity_details(raw: str | None) -> dict | None:
    if not raw:
        return None
    try:
        decoded = base64.urlsafe_b64decode(raw.strip() + "=" * (-len(raw.strip()) % 4))
        if len(decoded) > DETAILS_MAX_BYTES:
            raise ValueError("too large")
        details = IdentityCaptureDetails.model_validate(json.loads(decoded))
    except (binascii.Error, ValueError, ValidationError, UnicodeDecodeError):
        raise api_error(
            422, "IDENTITY_DETAILS_INVALID", "X-Identity-Details must be base64url JSON ≤ 2 KB"
        ) from None
    return details.model_dump(exclude_none=True)


async def latest_check(db: AsyncSession, session_id: str) -> IdentityCheck | None:
    return await db.scalar(
        select(IdentityCheck)
        .where(IdentityCheck.session_id == session_id, IdentityCheck.status.in_(VISIBLE_STATUSES))
        .order_by(IdentityCheck.created_at.desc())
        .limit(1)
    )


def capture_mode(session: ExamSession, latest: IdentityCheck | None) -> str:
    if session.status == SessionStatus.IDENTITY_CHECK:
        return "initial"
    if (
        session.status in ACTIVE_SESSION_STATUSES
        and latest is not None
        and latest.status == IdentityCheckStatus.REJECTED
    ):
        return "recapture"
    raise api_error(
        409, "IDENTITY_CHECK_NOT_EXPECTED", "Identity check is not expected", status=session.status
    )


def face_decision(check: IdentityCheck) -> str | None:
    """Решение сравнения с эталоном (MATCH/MISMATCH/MANUAL_REVIEW) или None для старых снимков."""
    match = (check.details_json or {}).get("face_match")
    return match.get("decision") if isinstance(match, dict) else None


def ai_verified(check: IdentityCheck) -> bool:
    """Снимок подтверждён сравнением с эталоном, а не проверяющим (решение можно пересмотреть)."""
    return (
        check.status == IdentityCheckStatus.VERIFIED
        and check.reviewed_by is None
        and face_decision(check) == "MATCH"
    )


def check_response(check: IdentityCheck) -> IdentityCheckResponse:
    details = dict(check.details_json or {})
    review = details.pop("review", None)
    return IdentityCheckResponse(
        id=check.id,
        session_id=check.session_id,
        method=check.method,
        status=check.status,
        media_type=check.media_type,
        sha256=check.sha256,
        size_bytes=check.size_bytes,
        created_at=check.created_at,
        reviewed_by=check.reviewed_by,
        reviewed_at=check.reviewed_at,
        deleted_at=check.deleted_at,
        details=details or None,
        review_rationale=review.get("rationale") if isinstance(review, dict) else None,
    )
