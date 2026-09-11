"""Эталонное фото для face verification (ТЗ §12, §22).

ТЗ §12: «Face verification с эталонным фото, если оно доступно и разрешено». Эталон задаёт сотрудник
с отдельным правом `biometrics:manage`: если бы студент загружал фото сам, он мог бы подставить фото
того, кто будет сдавать за него, и сверка потеряла бы смысл.

Сравнение выполняется локально в браузере (ТЗ §13): студент получает своё эталонное фото только
в рамках собственной сессии, пока идёт проверка личности или экзамен; эмбеддинг живёт в памяти
вкладки и на сервер не отправляется. Хранится только само фото — биометрический шаблон на сервере
не создаётся (ТЗ §12: шаблон допускается лишь при организационной необходимости). Каждое чтение
и изменение пишется в аудит.
"""

from __future__ import annotations

import hashlib
import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import write_audit
from ..core.errors import Forbidden, NotFound, ValidationFailed
from ..core.states import MediaStatus, SessionStatus
from ..core.storage import storage
from ..core.time import utcnow
from ..models.auth import User
from ..models.exam import ExamSession
from ..models.proctoring import MediaFile
from . import users as users_svc
from .media import _bucket_for

MAX_BYTES = 5 * 1024 * 1024
MEDIA_KIND = "reference_photo"
# статусы, в которых студенту нужен эталон: проверка личности и периодический identity drift на экзамене
SESSION_STATUSES_WITH_ACCESS = {SessionStatus.IDENTITY_CHECK, SessionStatus.READY, SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE}


def detect_image_type(content: bytes) -> tuple[str, str] | None:
    """Тип определяется по сигнатуре файла, а не по заявленному Content-Type."""
    if content[:3] == b"\xff\xd8\xff":
        return "image/jpeg", "jpg"
    if content[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png", "png"
    if content[:4] == b"RIFF" and content[8:12] == b"WEBP":
        return "image/webp", "webp"
    return None


async def _media(db: AsyncSession, media_id: str | None) -> MediaFile | None:
    if not media_id:
        return None
    media = (await db.execute(select(MediaFile).where(MediaFile.id == media_id))).scalar_one_or_none()
    if media is None or media.deleted_at is not None or media.status == MediaStatus.DELETED:
        return None
    return media


async def _read(media: MediaFile) -> bytes:
    return await storage.get_bytes(media.bucket, media.object_key)


async def _discard(db: AsyncSession, media: MediaFile) -> None:
    media.status = MediaStatus.DELETED
    media.deleted_at = utcnow()
    db.add(media)
    try:
        await storage.delete(media.bucket, media.object_key)
    except Exception:  # noqa: BLE001 — метаданные уже помечены удалёнными, объект подчистит retention
        pass


async def set_reference_photo(db: AsyncSession, actor: CurrentUser, user_id: str, content: bytes) -> User:
    target = await users_svc.get_user(db, actor, user_id)
    if not content:
        raise ValidationFailed("Файл пустой")
    if len(content) > MAX_BYTES:
        raise ValidationFailed("Фото слишком большое (максимум 5 МБ)")
    detected = detect_image_type(content)
    if detected is None:
        raise ValidationFailed("Поддерживаются только JPEG, PNG и WebP")
    content_type, ext = detected

    media_id = str(uuid.uuid4())
    sha = hashlib.sha256(content).hexdigest()
    media = MediaFile(
        id=media_id,
        organization_id=target.organization_id,
        owner_id=target.id,
        media_kind=MEDIA_KIND,
        bucket=_bucket_for(MEDIA_KIND),
        object_key=f"tenant/{target.organization_id}/identity/reference/{target.id}/{media_id}.{ext}",
        content_type=content_type,
        size_bytes=len(content),
        sha256=sha,
        sha256_verified=True,
        status=MediaStatus.VERIFIED,
        uploaded_at=utcnow(),
        upload_attempts=1,
    )
    await storage.put_bytes(media.bucket, media.object_key, content, content_type=content_type)
    db.add(media)

    previous = await _media(db, target.reference_photo_media_id)
    if previous is not None:
        await _discard(db, previous)
    target.reference_photo_media_id = media.id
    db.add(target)
    await db.flush()
    await write_audit(
        db, action="identity.reference_photo_set", object_type="user", object_id=target.id, actor_id=actor.id, actor_role=actor.primary_role,
        organization_id=target.organization_id, old_values={"media_id": previous.id if previous else None}, new_values={"media_id": media.id, "sha256": sha, "size_bytes": len(content)}, ip=actor.ip,
    )
    return target


async def delete_reference_photo(db: AsyncSession, actor: CurrentUser, user_id: str) -> User:
    target = await users_svc.get_user(db, actor, user_id)
    previous = await _media(db, target.reference_photo_media_id)
    if previous is not None:
        await _discard(db, previous)
    target.reference_photo_media_id = None
    db.add(target)
    await db.flush()
    await write_audit(
        db, action="identity.reference_photo_deleted", object_type="user", object_id=target.id, actor_id=actor.id, actor_role=actor.primary_role,
        organization_id=target.organization_id, old_values={"media_id": previous.id if previous else None}, ip=actor.ip,
    )
    return target


async def read_for_staff(db: AsyncSession, actor: CurrentUser, user_id: str) -> tuple[bytes, str]:
    target = await users_svc.get_user(db, actor, user_id)
    media = await _media(db, target.reference_photo_media_id)
    if media is None:
        raise NotFound("Эталонное фото не загружено")
    await write_audit(db, action="identity.reference_photo_viewed", object_type="user", object_id=target.id, actor_id=actor.id, actor_role=actor.primary_role, organization_id=target.organization_id, new_values={"media_id": media.id}, ip=actor.ip)
    return await _read(media), media.content_type or "application/octet-stream"


async def reference_available(db: AsyncSession, user_id: str) -> bool:
    row = (await db.execute(select(User.reference_photo_media_id).where(User.id == user_id))).scalar_one_or_none()
    return await _media(db, row) is not None


async def read_for_session(db: AsyncSession, actor: CurrentUser, session: ExamSession) -> tuple[bytes, str]:
    """Эталон для локальной сверки в браузере: только владельцу сессии и только пока он нужен."""
    if session.user_id != actor.id:
        raise Forbidden("Нет доступа")
    if session.status not in SESSION_STATUSES_WITH_ACCESS:
        raise Forbidden("Эталонное фото доступно только во время проверки личности и экзамена")
    identity_policy = (session.policy_snapshot or {}).get("identity") or {}
    if identity_policy.get("face_verification") is False:
        raise Forbidden("Сверка с эталонным фото отключена политикой")
    row = (await db.execute(select(User.reference_photo_media_id).where(User.id == actor.id))).scalar_one_or_none()
    media = await _media(db, row)
    if media is None:
        raise NotFound("Эталонное фото не загружено")
    await write_audit(
        db, action="identity.reference_photo_accessed", object_type="exam_session", object_id=session.id, actor_id=actor.id, actor_role=actor.primary_role,
        organization_id=session.organization_id, new_values={"media_id": media.id, "session_status": session.status.value}, ip=actor.ip,
    )
    return await _read(media), media.content_type or "application/octet-stream"
