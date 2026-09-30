"""Вложения вопросов (изображения): загрузка телом запроса, удаление, копирование.

Тело читается только после проверки прав и закрытия транзакции: медленный клиент не
держит соединение с БД (пул не исчерпывается). Проверяются размер, SHA-256 и сигнатура
файла; метаданные пишутся в ``media_files`` (kind QUESTION_ATTACHMENT) отдельной короткой
транзакцией, объект — в закрытое хранилище по ключу в стиле ТЗ §21.
"""

import hashlib
import logging
import re
from datetime import datetime
from tempfile import SpooledTemporaryFile
from urllib.parse import unquote

from fastapi import APIRouter, Depends, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_question
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.evidence_storage import EvidenceStorage, ObjectNotFoundError, get_evidence_storage
from app.models import MediaFile, MediaKind, MediaStatus, Question, uuid_str
from app.question_service import (
    MAX_ATTACHMENTS_PER_QUESTION,
    ensure_question_editable,
    question_attachments,
)
from app.schemas_exams import (
    QuestionAttachmentUploadResponse,
    error_responses,
)
from app.timeutils import utc_now

router = APIRouter(tags=["questions"])
logger = logging.getLogger(__name__)
ATTACHMENT_TYPES = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
}
SHA256_PATTERN = re.compile(r"^[0-9a-f]{64}$")
FORBIDDEN_FILENAME_CHARS = set('<>:"/\\|?*')
SPOOL_MEMORY_BYTES = 1024 * 1024


def sniff_image(head: bytes) -> str | None:
    """Тип изображения по сигнатуре (magic bytes); None — не изображение из белого списка."""
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head[:6] in {b"GIF87a", b"GIF89a"}:
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    return None


def clean_filename(raw: str | None, extension: str) -> str:
    """Имя из ``X-Filename`` (URL-encoded): без пути, управляющих и опасных символов."""
    name = unquote(raw or "", errors="replace").replace("\\", "/").split("/")[-1].strip()
    name = "".join(
        char for char in name if char.isprintable() and char not in FORBIDDEN_FILENAME_CHARS
    )
    name = name.strip(" .")[:200]
    return name or f"attachment.{extension}"


def attachment_key(
    organization_id: str, question_id: str, media_id: str, extension: str, now: datetime
) -> str:
    return (
        f"tenant/{organization_id}/question/{question_id}/"
        f"{now:%Y}/{now:%m}/{now:%d}/{media_id}.{extension}"
    )


def remove_quietly(storage: EvidenceStorage, object_key: str) -> None:
    try:
        storage.remove(object_key)
    except Exception:  # noqa: BLE001 - уборка не должна скрывать исходную ошибку
        logger.warning("could not remove orphaned question attachment object")


async def ensure_can_attach(db: AsyncSession, question: Question) -> None:
    if not question.is_active:
        raise api_error(409, "QUESTION_DELETED", "Restore the question before editing it")
    await ensure_question_editable(db, question)
    count = await db.scalar(
        select(func.count(MediaFile.id)).where(
            MediaFile.question_id == question.id,
            MediaFile.kind == MediaKind.QUESTION_ATTACHMENT,
            MediaFile.status == MediaStatus.AVAILABLE,
        )
    )
    if int(count or 0) >= MAX_ATTACHMENTS_PER_QUESTION:
        raise api_error(
            409,
            "ATTACHMENT_LIMIT",
            "Too many attachments for one question",
            limit=MAX_ATTACHMENTS_PER_QUESTION,
        )


def declared_length(request: Request, limit: int) -> int:
    try:
        length = int(request.headers.get("content-length", ""))
    except ValueError as exc:
        raise api_error(411, "ATTACHMENT_LENGTH_REQUIRED", "Content-Length is required") from exc
    if length <= 0:
        raise api_error(422, "ATTACHMENT_EMPTY", "Attachment is empty")
    if length > limit:
        raise api_error(413, "ATTACHMENT_TOO_LARGE", "Attachment is too large", max_bytes=limit)
    return length


@router.post(
    "/questions/{question_id}/attachments",
    response_model=QuestionAttachmentUploadResponse,
    status_code=status.HTTP_201_CREATED,
    responses=error_responses(
        {
            404: ["QUESTION_NOT_FOUND"],
            409: ["QUESTION_IN_USE", "QUESTION_DELETED", "ATTACHMENT_LIMIT"],
            411: ["ATTACHMENT_LENGTH_REQUIRED"],
            413: ["ATTACHMENT_TOO_LARGE"],
            415: ["ATTACHMENT_TYPE_UNSUPPORTED", "ATTACHMENT_TYPE_MISMATCH"],
            422: ["ATTACHMENT_EMPTY", "ATTACHMENT_INTEGRITY"],
        }
    ),
)
async def upload_attachment(
    question_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
) -> QuestionAttachmentUploadResponse:
    """Тело — файл изображения (image/png|jpeg|webp|gif), заголовки ``X-Filename``
    (URL-encoded) и ``X-Content-Sha256``."""
    limit = get_settings().question_attachment_max_bytes
    media_type = request.headers.get("content-type", "").split(";")[0].strip().lower()
    extension = ATTACHMENT_TYPES.get(media_type)
    if extension is None:
        raise api_error(
            415,
            "ATTACHMENT_TYPE_UNSUPPORTED",
            "Attachment must be PNG, JPEG, WebP or GIF",
            allowed=sorted(ATTACHMENT_TYPES),
        )
    length = declared_length(request, limit)
    declared_sha = request.headers.get("x-content-sha256", "").strip().lower()
    if not SHA256_PATTERN.match(declared_sha):
        raise api_error(422, "ATTACHMENT_INTEGRITY", "X-Content-Sha256 header is required")
    filename = clean_filename(request.headers.get("x-filename"), extension)
    organization_id, actor_id = principal.organization_id, principal.user.id

    question = await authorize_question(db, principal, question_id)
    await ensure_can_attach(db, question)
    # Транзакция закрывается до чтения тела: соединение возвращается в пул.
    await db.commit()

    media_id = uuid_str()
    object_key = attachment_key(organization_id, question_id, media_id, extension, utc_now())
    digest = hashlib.sha256()
    received = 0
    head = b""
    with SpooledTemporaryFile(max_size=SPOOL_MEMORY_BYTES) as buffer:
        async for chunk in request.stream():
            received += len(chunk)
            if received > length:
                raise api_error(
                    413, "ATTACHMENT_TOO_LARGE", "Body exceeds Content-Length", max_bytes=limit
                )
            if len(head) < 16:
                head += chunk[: 16 - len(head)]
            digest.update(chunk)
            buffer.write(chunk)
        if received != length or digest.hexdigest() != declared_sha:
            raise api_error(422, "ATTACHMENT_INTEGRITY", "Size or SHA-256 does not match")
        if sniff_image(head) != media_type:
            raise api_error(
                415, "ATTACHMENT_TYPE_MISMATCH", "File content does not match Content-Type"
            )
        buffer.seek(0)
        await run_in_threadpool(storage.put, object_key, buffer, received, media_type)

    try:
        question = await authorize_question(db, principal, question_id, lock=True)
        await ensure_can_attach(db, question)
        db.add(
            MediaFile(
                id=media_id,
                organization_id=organization_id,
                kind=MediaKind.QUESTION_ATTACHMENT,
                status=MediaStatus.AVAILABLE,
                object_key=object_key,
                media_type=media_type,
                filename=filename,
                size_bytes=received,
                sha256=declared_sha,
                uploaded_by=actor_id,
                question_id=question_id,
            )
        )
        add_audit_log(
            db,
            request=request,
            action="question.attachment_added",
            object_type="question",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=question_id,
            new_values={"attachment_id": media_id, "media_type": media_type, "size": received},
        )
        await db.commit()
    except Exception:
        await db.rollback()
        await run_in_threadpool(remove_quietly, storage, object_key)
        raise
    return QuestionAttachmentUploadResponse(
        id=media_id,
        filename=filename,
        media_type=media_type,
        size_bytes=received,
        sha256=declared_sha,
    )


@router.delete(
    "/questions/{question_id}/attachments/{attachment_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses=error_responses(
        {404: ["QUESTION_NOT_FOUND", "ATTACHMENT_NOT_FOUND"], 409: ["QUESTION_IN_USE"]}
    ),
)
async def delete_attachment(
    question_id: str,
    attachment_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
) -> Response:
    organization_id, actor_id = principal.organization_id, principal.user.id
    question = await authorize_question(db, principal, question_id, lock=True)
    await ensure_question_editable(db, question)
    media = await db.scalar(
        select(MediaFile).where(
            MediaFile.id == attachment_id,
            MediaFile.question_id == question.id,
            MediaFile.kind == MediaKind.QUESTION_ATTACHMENT,
            MediaFile.status == MediaStatus.AVAILABLE,
        )
    )
    if media is None:
        raise api_error(404, "ATTACHMENT_NOT_FOUND", "Attachment not found")
    object_key = media.object_key
    media.status = MediaStatus.DELETED
    media.deleted_at = utc_now()
    add_audit_log(
        db,
        request=request,
        action="question.attachment_deleted",
        object_type="question",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=question_id,
        old_values={"attachment_id": attachment_id},
    )
    await db.commit()
    await run_in_threadpool(remove_quietly, storage, object_key)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def copy_object(
    storage: EvidenceStorage, source_key: str, target_key: str, size: int, media_type: str
) -> bool:
    try:
        with SpooledTemporaryFile(max_size=SPOOL_MEMORY_BYTES) as buffer:
            for chunk in storage.open(source_key):
                buffer.write(chunk)
            buffer.seek(0)
            storage.put(target_key, buffer, size, media_type)
    except ObjectNotFoundError:
        logger.warning("question attachment object is missing; not copied")
        return False
    return True


async def copy_attachments(
    db: AsyncSession,
    storage: EvidenceStorage,
    *,
    source_id: str,
    target: Question,
    actor_id: str,
) -> list[str]:
    """Копирует вложения при дублировании вопроса; возвращает новые ключи (для уборки)."""
    created: list[str] = []
    now = utc_now()
    for media in (await question_attachments(db, [source_id])).get(source_id, []):
        media_id = uuid_str()
        extension = ATTACHMENT_TYPES.get(media.media_type, "bin")
        object_key = attachment_key(target.organization_id, target.id, media_id, extension, now)
        copied = await run_in_threadpool(
            copy_object, storage, media.object_key, object_key, media.size_bytes, media.media_type
        )
        if not copied:
            continue
        created.append(object_key)
        db.add(
            MediaFile(
                id=media_id,
                organization_id=target.organization_id,
                kind=MediaKind.QUESTION_ATTACHMENT,
                status=MediaStatus.AVAILABLE,
                object_key=object_key,
                media_type=media.media_type,
                filename=media.filename,
                size_bytes=media.size_bytes,
                sha256=media.sha256,
                uploaded_by=actor_id,
                question_id=target.id,
            )
        )
    return created
