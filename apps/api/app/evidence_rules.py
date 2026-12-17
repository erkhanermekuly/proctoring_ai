"""Правила evidence: окно поздней загрузки, триггеры, ключ объекта (ТЗ §21), сигнатуры."""

from datetime import datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.errors import api_error
from app.models import (
    ACTIVE_SESSION_STATUSES,
    EvidenceArtifact,
    ExamSession,
    ProctoringEvent,
    SessionStatus,
)
from app.timeutils import as_utc, utc_now

# Клипы, снятые до сдачи, принимаются ещё столько после submitted_at (очередь повторов).
LATE_UPLOAD_WINDOW = timedelta(minutes=10)
CAPTURE_TOLERANCE = timedelta(seconds=5)
MP4_BOX_TYPES = frozenset({b"ftyp", b"styp", b"moov", b"moof", b"free", b"skip", b"wide", b"mdat"})
EBML_MAGIC = b"\x1a\x45\xdf\xa3"


def container_signature_ok(media_type: str, head: bytes) -> bool:
    """Сигнатура контейнера: WebM (EBML) или ISO BMFF (MP4)."""
    if media_type.endswith("/webm"):
        return head[:4] == EBML_MAGIC
    if media_type.endswith("/mp4"):
        return len(head) >= 8 and head[4:8] in MP4_BOX_TYPES
    return False


def extension_for(media_type: str) -> str:
    return "mp4" if media_type.endswith("mp4") else "webm"


def evidence_object_key(
    *,
    organization_id: str,
    exam_id: str,
    session_id: str,
    incident_id: str | None,
    artifact_id: str,
    media_type: str,
    at: datetime,
) -> str:
    """tenant/{org}/exam/{exam}/session/{session}/{yyyy}/{mm}/{dd}/{incident}/{id}.{ext}."""
    return (
        f"tenant/{organization_id}/exam/{exam_id}/session/{session_id}/"
        f"{at:%Y/%m/%d}/{incident_id or 'no-incident'}/{artifact_id}.{extension_for(media_type)}"
    )


async def ensure_session_storage_quota(db: AsyncSession, session_id: str, size_bytes: int) -> None:
    """Квота хранилища одной попытки: число и суммарный объём записей (кроме удалённых).

    Без неё клиент мог бы регистрировать записи по 50 МБ без ограничения и заполнить MinIO —
    тогда отказали бы загрузки всех идущих экзаменов."""
    settings = get_settings()
    used, count = (
        await db.execute(
            select(func.coalesce(func.sum(EvidenceArtifact.size_bytes), 0), func.count()).where(
                EvidenceArtifact.session_id == session_id, EvidenceArtifact.deleted_at.is_(None)
            )
        )
    ).one()
    if (
        int(count) >= settings.evidence_session_max_items
        or int(used) + size_bytes > settings.evidence_session_max_bytes
    ):
        raise api_error(
            413,
            "EVIDENCE_QUOTA_EXCEEDED",
            "The attempt has reached its storage limit for recordings",
            max_bytes=settings.evidence_session_max_bytes,
            max_items=settings.evidence_session_max_items,
        )


def ensure_evidence_accepted(session: ExamSession, clip_started_at: datetime) -> None:
    if session.status in ACTIVE_SESSION_STATUSES:
        return
    if (
        session.status in {SessionStatus.COMPLETED, SessionStatus.TERMINATED}
        and session.submitted_at
    ):
        submitted = as_utc(session.submitted_at)
        if (
            utc_now() <= submitted + LATE_UPLOAD_WINDOW
            and as_utc(clip_started_at) <= submitted + CAPTURE_TOLERANCE
        ):
            return
    raise api_error(
        409, "EVIDENCE_NOT_ACCEPTED", "Session is not accepting evidence", status=session.status
    )


async def resolve_trigger_events(
    db: AsyncSession, session_id: str, references: list[str]
) -> list[str]:
    """Триггеры: серверные id событий или клиентские sequence number этой сессии."""
    unique = list(dict.fromkeys(references))
    sequences = [int(item) for item in unique if item.isdigit()]
    ids = [item for item in unique if not item.isdigit()]
    resolved: list[str] = []
    missing: list[str] = []
    if sequences:
        by_sequence = dict(
            (
                await db.execute(
                    select(ProctoringEvent.sequence_number, ProctoringEvent.id).where(
                        ProctoringEvent.session_id == session_id,
                        ProctoringEvent.sequence_number.in_(sequences),
                    )
                )
            ).all()
        )
        missing += [str(item) for item in sequences if item not in by_sequence]
        resolved += [by_sequence[item] for item in sequences if item in by_sequence]
    if ids:
        found = set(
            await db.scalars(
                select(ProctoringEvent.id).where(
                    ProctoringEvent.session_id == session_id, ProctoringEvent.id.in_(ids)
                )
            )
        )
        missing += [item for item in ids if item not in found]
        resolved += [item for item in ids if item in found]
    if missing:
        # Клиент повторяет позже: событие-триггер может быть ещё в пути (очередь офлайн).
        raise api_error(422, "EVIDENCE_TRIGGER_UNKNOWN", "Unknown trigger event", missing=missing)
    return list(dict.fromkeys(resolved))
