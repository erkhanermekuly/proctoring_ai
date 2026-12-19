"""Выдача объектов закрытого хранилища по подписанной ссылке с поддержкой Range."""

import logging
import re

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.concurrency import iterate_in_threadpool, run_in_threadpool
from fastapi.responses import StreamingResponse
from redis.exceptions import RedisError

from app.audit import add_audit_log
from app.db import get_session_factory
from app.evidence_storage import EvidenceStorage, ObjectNotFoundError, get_evidence_storage
from app.media import (
    INLINE_MEDIA_TYPES,
    MediaGrant,
    MediaTokenError,
    content_disposition,
    decode_media_token,
)
from app.processing_policy import TEACHING_MEDIA_KINDS, require_server_media
from app.redis_client import get_redis

router = APIRouter(tags=["media"])
logger = logging.getLogger(__name__)
RANGE_PATTERN = re.compile(r"^bytes=(\d*)-(\d*)$")


def not_found() -> HTTPException:
    return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")


def parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """Один диапазон `bytes=a-b`; None — отдать объект целиком."""
    if not header:
        return None
    match = RANGE_PATTERN.match(header.strip())
    if not match or size == 0:
        raise HTTPException(
            status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
            headers={"Content-Range": f"bytes */{size}"},
        )
    start_text, end_text = match.groups()
    if start_text == "":
        # bytes=-N — последние N байт.
        suffix = int(end_text or 0)
        if suffix == 0:
            raise HTTPException(
                status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
                headers={"Content-Range": f"bytes */{size}"},
            )
        return max(0, size - suffix), size - 1
    start = int(start_text)
    end = int(end_text) if end_text else size - 1
    if start >= size or end < start:
        raise HTTPException(
            status_code=status.HTTP_416_RANGE_NOT_SATISFIABLE,
            headers={"Content-Range": f"bytes */{size}"},
        )
    return start, min(end, size - 1)


async def audit_first_access(grant: MediaGrant, request: Request) -> None:
    """Первое обращение по ссылке фиксируется в аудите (плеер делает много Range-запросов)."""
    try:
        first = await get_redis().set(f"media:accessed:{grant.jti}", "1", nx=True, ex=86400)
    except RedisError:
        first = True
    if not first:
        return
    try:
        async with get_session_factory()() as db:
            add_audit_log(
                db,
                request=request,
                action="media.accessed",
                object_type=grant.kind or "media",
                object_id=grant.ref_id or None,
                organization_id=grant.organization_id or None,
                actor_id=grant.user_id or None,
                new_values={"media_type": grant.media_type},
            )
            await db.commit()
    except Exception:  # noqa: BLE001 - аудит доступа не должен ломать воспроизведение
        logger.exception("media access audit failed")


@router.get("/media/{token}")
async def get_media(
    token: str,
    request: Request,
    download: bool = False,
    storage: EvidenceStorage = Depends(get_evidence_storage),
) -> Response:
    try:
        grant = decode_media_token(token)
    except MediaTokenError:
        raise not_found() from None
    # Вложения вопросов — учебный материал; медиа студента (evidence, снимки личности, эталон,
    # файлы ответов) на origin с LOCAL_ONLY не выдаются даже по ранее выпущенной ссылке.
    if grant.kind not in TEACHING_MEDIA_KINDS:
        require_server_media()
    try:
        size = await run_in_threadpool(storage.stat, grant.object_key)
    except ObjectNotFoundError:
        raise not_found() from None
    byte_range = parse_range(request.headers.get("range"), size)
    await audit_first_access(grant, request)

    inline = grant.media_type in INLINE_MEDIA_TYPES and not download
    headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
        "Content-Disposition": content_disposition(grant.filename, attachment=not inline),
        "X-Content-Type-Options": "nosniff",
    }
    media_type = grant.media_type if inline else "application/octet-stream"
    if byte_range is None:
        headers["Content-Length"] = str(size)
        chunks = storage.open(grant.object_key)
        return StreamingResponse(
            iterate_in_threadpool(chunks), media_type=media_type, headers=headers
        )
    start, end = byte_range
    length = end - start + 1
    headers["Content-Length"] = str(length)
    headers["Content-Range"] = f"bytes {start}-{end}/{size}"
    chunks = storage.open(grant.object_key, offset=start, length=length)
    return StreamingResponse(
        iterate_in_threadpool(chunks),
        status_code=status.HTTP_206_PARTIAL_CONTENT,
        media_type=media_type,
        headers=headers,
    )
