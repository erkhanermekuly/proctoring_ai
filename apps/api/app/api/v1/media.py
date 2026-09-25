"""Evidence/media (ТЗ §16, §18 POST /media/presign, §21)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, File, Form, Query, UploadFile
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.config import settings
from ...core.db import get_db
from ...core.errors import Forbidden
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.common import OkResponse
from ...schemas.media import CompleteIn, DownloadOut, LegalHoldIn, MediaOut, PresignIn, PresignOut, RetentionResult
from ...services import media as svc
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/media", tags=["media"])


@router.post("/presign", response_model=PresignOut)
async def presign(body: PresignIn, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> PresignOut:
    await check_rate_limit("upload", user.id)
    return PresignOut(**await svc.presign_upload(db, user, body))


@router.post("/{media_id}/complete", response_model=MediaOut)
async def complete(media_id: str, body: CompleteIn, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> MediaOut:
    media = await svc.get_media(db, user, media_id)
    return MediaOut.model_validate(await svc.complete_upload(db, user, media, body))


@router.post("/{media_id}/upload", response_model=MediaOut)
async def stream_upload(
    media_id: str,
    file: UploadFile = File(...),
    # id клиентских событий, из-за которых снят клип: по ним evidence связывается с инцидентом (ТЗ §16)
    client_event_ids: str | None = Form(None),
    user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)),
    db: AsyncSession = Depends(get_db, scope="function"),
) -> MediaOut:
    await check_rate_limit("upload", user.id)
    media = await svc.get_media(db, user, media_id)
    # читаем на байт больше лимита: так превышение видно, но лишнее в память не попадает
    content = await file.read(settings.max_upload_bytes + 1)
    ids = [x for x in (client_event_ids or "").split(",") if x]
    return MediaOut.model_validate(await svc.stream_upload(db, user, media, content, file.content_type, ids or None))


@router.get("/{media_id}", response_model=MediaOut)
async def get_media(media_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> MediaOut:
    media = await svc.get_media(db, user, media_id)
    if media.owner_id != user.id and not user.has_any(Perm.EVIDENCE_READ, Perm.INCIDENTS_READ, Perm.BIOMETRICS_READ, Perm.REPORTS_READ):
        raise Forbidden("Нет доступа к файлу")
    return MediaOut.model_validate(media)


@router.get("/{media_id}/download", response_model=DownloadOut)
async def download(media_id: str, mode: str = Query("view", pattern="^(view|download)$"), user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> DownloadOut:
    media = await svc.get_media(db, user, media_id)
    return DownloadOut(**await svc.presign_download(db, user, media, mode=mode))


@router.post("/{media_id}/legal-hold", response_model=MediaOut)
async def legal_hold(media_id: str, body: LegalHoldIn, user: CurrentUser = Depends(require(Perm.RETENTION_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> MediaOut:
    media = await svc.get_media(db, user, media_id)
    return MediaOut.model_validate(await svc.set_legal_hold(db, user, media, legal_hold=body.legal_hold, reason=body.reason))


@router.delete("/{media_id}", response_model=OkResponse)
async def delete_media(media_id: str, reason: str = "admin", user: CurrentUser = Depends(require(Perm.RETENTION_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    media = await svc.get_media(db, user, media_id)
    await svc.delete_media(db, user, media, reason=reason)
    return OkResponse(message="Файл удалён")


@router.post("/retention/apply", response_model=RetentionResult)
async def apply_retention(user: CurrentUser = Depends(require(Perm.RETENTION_MANAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> RetentionResult:  # noqa: ARG001
    return RetentionResult(**await svc.apply_retention(db))
