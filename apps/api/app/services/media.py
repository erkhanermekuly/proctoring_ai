"""Evidence/media (ТЗ §16, §21): presigned upload, backend streaming fallback, метаданные, retention, аудит доступа."""

from __future__ import annotations

import hashlib
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core import metrics
from ..core.audit import write_audit
from ..core.config import settings
from ..core.errors import Conflict, Forbidden, NotFound, ValidationFailed
from ..core.rbac import Perm
from ..core.states import IncidentStatus, MediaStatus, SessionStatus
from ..core.storage import object_key, storage
from ..core.time import utcnow
from ..models.admin import RetentionRule
from ..models.exam import ExamSession
from ..models.proctoring import Incident, MediaFile, ProctoringEvent
from ..schemas.media import EVIDENCE_KINDS, CompleteIn, PresignIn

CONTENT_TYPES = {"mp4": "video/mp4", "webm": "video/webm", "ogg": "audio/ogg", "wav": "audio/wav", "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "pdf": "application/pdf"}

#: Сигнатуры форматов, допустимых как доказательство. Тип определяется по содержимому файла,
#: а не по заявленному клиентом Content-Type: клиент — не граница доверия (ТЗ §22).
_SIGNATURES: tuple[tuple[bytes, int, str], ...] = (
    (b"\x1a\x45\xdf\xa3", 0, "webm"),  # EBML: WebM и Matroska
    (b"ftyp", 4, "mp4"),
    (b"OggS", 0, "ogg"),
    (b"RIFF", 0, "riff"),  # WAV (RIFF....WAVE)
    (b"\xff\xd8\xff", 0, "jpg"),
    (b"\x89PNG\r\n\x1a\n", 0, "png"),
)


def detect_media_format(content: bytes) -> str | None:
    """Формат по сигнатуре или None, если содержимое не похоже ни на один допустимый."""
    for magic, offset, name in _SIGNATURES:
        if content[offset : offset + len(magic)] == magic:
            return name
    return None


def _bucket_for(kind: str) -> str:
    if kind in EVIDENCE_KINDS or kind in ("identity_capture", "reference_photo"):
        return settings.minio_bucket_evidence
    if kind == "export":
        return settings.minio_bucket_exports
    if kind == "avatar":
        return settings.minio_bucket_avatars
    return settings.minio_bucket_temp if kind == "temp" else settings.minio_bucket_evidence


async def _retention_days(db: AsyncSession, organization_id: str, kind: str, session: ExamSession | None) -> int:
    if session and session.policy_snapshot and kind in EVIDENCE_KINDS:
        days = (session.policy_snapshot.get("evidence") or {}).get("retention_days")
        if days:
            return int(days)
    target = "identity_capture" if kind == "identity_capture" else ("exports" if kind == "export" else "evidence")
    rule = (await db.execute(select(RetentionRule).where(RetentionRule.target == target, (RetentionRule.organization_id == organization_id) | (RetentionRule.organization_id.is_(None))).order_by(RetentionRule.organization_id.desc()))).scalars().first()
    return int(rule.days) if rule else settings.evidence_retention_days_default


async def presign_upload(db: AsyncSession, user: CurrentUser, data: PresignIn) -> dict[str, Any]:
    session = (await db.execute(select(ExamSession).where(ExamSession.id == data.session_id))).scalar_one_or_none()
    if session is None or session.organization_id != user.organization_id:
        raise NotFound("Сессия не найдена")
    if session.user_id != user.id:
        raise Forbidden("Загружать evidence может только владелец сессии")
    if session.status in (SessionStatus.COMPLETED, SessionStatus.TERMINATED) and data.media_kind in EVIDENCE_KINDS:
        # допускаем догрузку из retry-очереди в течение часа после завершения (ТЗ §16, §23)
        ended = session.completed_at or session.terminated_at or utcnow()
        if utcnow() - ended > timedelta(hours=1):
            raise Conflict("Окно загрузки evidence закрыто", code="upload_window_closed")
    if data.incident_id:
        inc = (await db.execute(select(Incident).where(Incident.id == data.incident_id, Incident.session_id == session.id))).scalar_one_or_none()
        if inc is None:
            raise ValidationFailed("Инцидент не относится к сессии")
    now = utcnow()
    media = MediaFile(
        organization_id=session.organization_id, exam_id=session.exam_id, session_id=session.id, incident_id=data.incident_id, owner_id=user.id, media_kind=data.media_kind, bucket=_bucket_for(data.media_kind), object_key="pending",
        content_type=data.content_type or CONTENT_TYPES.get(data.ext), codec=data.codec, duration_ms=data.duration_ms, size_bytes=data.size_bytes, sha256=data.sha256, started_at=data.started_at, ended_at=data.ended_at, trigger_at=data.trigger_at,
        pre_seconds=data.pre_seconds, post_seconds=data.post_seconds, status=MediaStatus.PENDING, sse="AES256" if settings.minio_sse_enabled else None, meta={"client_event_ids": data.client_event_ids} if data.client_event_ids else None,
    )
    db.add(media)
    await db.flush()
    media.object_key = object_key(tenant_id=session.organization_id, exam_id=session.exam_id, session_id=session.id, media_id=media.id, ext=data.ext, incident_id=data.incident_id, at=now)
    media.retention_until = now + timedelta(days=await _retention_days(db, session.organization_id, data.media_kind, session))
    db.add(media)
    await db.flush()
    upload: dict[str, Any] = {"url": None, "method": "PUT", "headers": {}, "expires_in": None}
    mode = "backend_stream"
    if not settings.is_test:
        try:
            upload = await storage.presign_put(media.bucket, media.object_key, content_type=media.content_type)
            mode = "presigned"
        except Exception:  # noqa: BLE001 — MinIO недоступен: fallback backend streaming (ТЗ §16)
            mode = "backend_stream"
    return {
        "media_id": media.id, "bucket": media.bucket, "object_key": media.object_key, "status": media.status.value, "upload_mode": mode, "upload": upload,
        "stream_upload_path": f"{settings.api_prefix}/media/{media.id}/upload", "retention_until": media.retention_until, "server_time": now,
    }


async def get_media(db: AsyncSession, user: CurrentUser, media_id: str) -> MediaFile:
    m = (await db.execute(select(MediaFile).where(MediaFile.id == media_id, MediaFile.organization_id == user.organization_id))).scalar_one_or_none()
    if m is None:
        raise NotFound("Файл не найден")
    return m


def _link_incident_by_events(db: AsyncSession, media: MediaFile, event_ids: list[str]) -> None:
    pass


async def _link_incident(db: AsyncSession, media: MediaFile, *, incident_id: str | None, client_event_ids: list[str] | None) -> None:
    """Привязка клипа к инциденту: явный incident_id, иначе — инцидент событий, из-за которых клип снят.

    На момент presign инцидента обычно ещё нет: события группируются в инцидент на сервере уже после
    того, как клиент начал загрузку. Поэтому связь устанавливается при завершении загрузки — любым
    из двух путей (presigned complete или backend streaming), иначе evidence останется «ничьим».
    """
    if incident_id and not media.incident_id:
        inc = (await db.execute(select(Incident).where(Incident.id == incident_id, Incident.session_id == media.session_id))).scalar_one_or_none()
        if inc:
            media.incident_id = inc.id
    if not media.incident_id and client_event_ids:
        inc_id = (await db.execute(select(ProctoringEvent.incident_id).where(ProctoringEvent.session_id == media.session_id, ProctoringEvent.client_event_id.in_(client_event_ids), ProctoringEvent.incident_id.is_not(None)).limit(1))).scalar_one_or_none()
        if inc_id:
            media.incident_id = inc_id


async def complete_upload(db: AsyncSession, user: CurrentUser, media: MediaFile, data: CompleteIn) -> MediaFile:
    if media.owner_id != user.id:
        raise Forbidden("Нет доступа")
    if media.status not in (MediaStatus.PENDING, MediaStatus.FAILED):
        return media
    media.sha256 = data.sha256
    media.size_bytes = data.size_bytes
    media.duration_ms = data.duration_ms if data.duration_ms is not None else media.duration_ms
    media.codec = data.codec or media.codec
    media.encrypted_client_side = data.encrypted_client_side
    media.uploaded_at = utcnow()
    media.upload_attempts += 1
    media.status = MediaStatus.UPLOADED
    meta = dict(media.meta or {})
    if data.etag:
        meta["etag"] = data.etag
    if data.client_event_ids:
        meta["client_event_ids"] = data.client_event_ids
    media.meta = meta or None
    await _link_incident(db, media, incident_id=data.incident_id, client_event_ids=list(meta.get("client_event_ids") or []))
    db.add(media)
    await db.flush()
    metrics.evidence_uploads_total.inc()
    try:
        from worker_dispatch import send_task  # type: ignore  # noqa: F401
    except Exception:  # noqa: BLE001
        pass
    try:
        from ..core.tasks import send_task

        send_task("worker.tasks.media.verify_upload", args=[media.id], queue="media")
    except Exception:  # noqa: BLE001
        pass
    return media


async def stream_upload(db: AsyncSession, user: CurrentUser, media: MediaFile, content: bytes, content_type: str | None, client_event_ids: list[str] | None = None) -> MediaFile:
    """Fallback: загрузка через backend (ТЗ §16), файл сохраняется в MinIO сервером.

    Клип привязывается к инциденту так же, как при presigned-загрузке: иначе evidence, доставленное
    запасным путём, оставалось бы не связанным с нарушением и не попадало бы в карточку инцидента.
    """
    if media.owner_id != user.id:
        raise Forbidden("Нет доступа")
    if not content:
        raise ValidationFailed("Файл пустой")
    if len(content) > settings.max_upload_bytes:
        raise ValidationFailed(f"Файл слишком большой (максимум {settings.max_upload_bytes // (1024 * 1024)} МБ)")
    if detect_media_format(content) is None:
        # заявленный Content-Type сюда не годится: его задаёт клиент, а он не граница доверия
        raise ValidationFailed("Формат файла не распознан: ожидается WebM, MP4, Ogg, WAV, JPEG или PNG")
    sha = hashlib.sha256(content).hexdigest()
    if media.sha256 and media.sha256 != sha:
        media.status = MediaStatus.FAILED
        db.add(media)
        metrics.evidence_upload_failures.inc()
        raise ValidationFailed("SHA-256 не совпадает с заявленным")
    stored = False
    if not settings.is_test:
        try:
            await storage.put_bytes(media.bucket, media.object_key, content, content_type=content_type or media.content_type or "application/octet-stream")
            stored = True
        except Exception:  # noqa: BLE001
            stored = False
    media.sha256 = sha
    media.size_bytes = len(content)
    media.uploaded_at = utcnow()
    media.upload_attempts += 1
    media.status = MediaStatus.VERIFIED if (stored or settings.is_test) else MediaStatus.FAILED
    media.sha256_verified = stored or settings.is_test
    if client_event_ids:
        media.meta = {**(media.meta or {}), "client_event_ids": client_event_ids}
    await _link_incident(db, media, incident_id=None, client_event_ids=client_event_ids or list((media.meta or {}).get("client_event_ids") or []))
    if not (stored or settings.is_test):
        metrics.evidence_upload_failures.inc()
    else:
        metrics.evidence_uploads_total.inc()
    db.add(media)
    await db.flush()
    return media


async def presign_download(db: AsyncSession, user: CurrentUser, media: MediaFile, *, mode: str = "view") -> dict[str, Any]:
    """Короткоживущий signed URL; просмотр/скачивание аудируется (ТЗ §16, §21, §22)."""
    if media.deleted_at is not None or media.status == MediaStatus.DELETED:
        raise NotFound("Файл удалён по политике хранения")
    if media.media_kind == "identity_capture":
        if not user.has(Perm.BIOMETRICS_READ) and media.owner_id != user.id:
            raise Forbidden("Доступ к биометрическим данным требует отдельного права (ТЗ §22)")
    elif media.media_kind in EVIDENCE_KINDS:
        if not user.has_any(Perm.EVIDENCE_READ, Perm.EVIDENCE_DOWNLOAD):
            raise Forbidden("Нет права на просмотр evidence")
        if mode == "download" and not user.has(Perm.EVIDENCE_DOWNLOAD) and not user.is_admin():
            raise Forbidden("Нет права на скачивание evidence")
    elif media.media_kind == "export":
        if not user.has_any(Perm.REPORTS_EXPORT, Perm.RESULTS_EXPORT) and media.owner_id != user.id:
            raise Forbidden("Нет доступа к экспорту")
    elif media.owner_id != user.id and not user.has_any(Perm.RESULTS_READ, Perm.RESULTS_GRADE):
        raise Forbidden("Нет доступа к файлу")
    ttl = settings.presign_download_ttl_seconds
    url = f"{settings.api_prefix}/media/{media.id}/content"
    if not settings.is_test:
        try:
            url = await storage.presign_get(media.bucket, media.object_key, ttl=ttl, filename=f"{media.id}.{media.object_key.rsplit('.', 1)[-1]}" if mode == "download" else None)
        except Exception:  # noqa: BLE001
            pass
    await write_audit(db, action=f"evidence.{mode}", object_type="media_file", object_id=media.id, actor_id=user.id, actor_role=user.primary_role, organization_id=media.organization_id, details={"media_kind": media.media_kind, "session_id": media.session_id, "incident_id": media.incident_id}, ip=user.ip, user_agent=user.user_agent)
    return {"media_id": media.id, "url": url, "expires_in": ttl, "mode": mode, "content_type": media.content_type, "sha256": media.sha256}


async def set_legal_hold(db: AsyncSession, user: CurrentUser, media: MediaFile, *, legal_hold: bool, reason: str | None) -> MediaFile:
    old = media.legal_hold
    media.legal_hold = legal_hold
    db.add(media)
    await write_audit(db, action="evidence.legal_hold", object_type="media_file", object_id=media.id, actor_id=user.id, actor_role=user.primary_role, organization_id=media.organization_id, old_values={"legal_hold": old}, new_values={"legal_hold": legal_hold, "reason": reason}, ip=user.ip)
    return media


async def delete_media(db: AsyncSession, user: CurrentUser | None, media: MediaFile, *, reason: str) -> None:
    if media.legal_hold:
        raise Conflict("Файл под legal hold (Object Lock/WORM)", code="legal_hold")
    if not settings.is_test:
        try:
            await storage.delete(media.bucket, media.object_key)
        except Exception:  # noqa: BLE001
            pass
    media.status = MediaStatus.DELETED
    media.deleted_at = utcnow()
    db.add(media)
    await write_audit(db, action="evidence.delete", object_type="media_file", object_id=media.id, actor_id=user.id if user else None, actor_role=user.primary_role if user else "system", organization_id=media.organization_id, details={"reason": reason, "media_kind": media.media_kind}, ip=user.ip if user else None)


async def apply_retention(db: AsyncSession, now: datetime | None = None, *, keep_confirmed: bool = True) -> dict[str, int]:
    """Retention policy автоматически удаляет старые evidence (ТЗ §16, §21)."""
    now = now or utcnow()
    rows = (await db.execute(select(MediaFile).where(MediaFile.retention_until.is_not(None), MediaFile.retention_until < now, MediaFile.deleted_at.is_(None), MediaFile.status != MediaStatus.DELETED))).scalars().all()
    stats = {"checked": len(rows), "deleted": 0, "skipped_legal_hold": 0, "skipped_confirmed": 0, "failed": 0}
    for m in rows:
        if m.legal_hold:
            stats["skipped_legal_hold"] += 1
            continue
        if keep_confirmed and m.incident_id:
            inc = (await db.execute(select(Incident.status).where(Incident.id == m.incident_id))).scalar_one_or_none()
            if inc in (IncidentStatus.CONFIRMED, IncidentStatus.APPEALED):
                stats["skipped_confirmed"] += 1
                continue
        try:
            await delete_media(db, None, m, reason="retention")
            stats["deleted"] += 1
        except Exception:  # noqa: BLE001
            stats["failed"] += 1
    await db.flush()
    return stats


async def verify_upload(db: AsyncSession, media: MediaFile) -> MediaFile:
    """Проверка объекта в MinIO после загрузки (worker): наличие, размер, ETag/sha256."""
    if media.status != MediaStatus.UPLOADED:
        return media
    if settings.is_test:
        media.status = MediaStatus.VERIFIED
        media.sha256_verified = True
        db.add(media)
        return media
    try:
        head = await storage.head(media.bucket, media.object_key)
    except Exception:  # noqa: BLE001
        return media
    if head is None or (media.size_bytes and head.get("size") not in (None, media.size_bytes)):
        media.status = MediaStatus.FAILED
        metrics.evidence_upload_failures.inc()
    else:
        media.status = MediaStatus.VERIFIED
        etag = (media.meta or {}).get("etag") or head.get("etag")
        if media.size_bytes and media.size_bytes <= 50 * 1024 * 1024:
            try:
                data = await storage.get_bytes(media.bucket, media.object_key)
                media.sha256_verified = hashlib.sha256(data).hexdigest() == media.sha256
            except Exception:  # noqa: BLE001
                media.sha256_verified = False
        else:
            media.sha256_verified = bool(etag)
    db.add(media)
    return media
