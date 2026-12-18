"""``POST /media/presign`` (ТЗ §18): короткоживущая ссылка на медиа прокторинга по его id.

Платформа не выдаёт браузеру прямых presigned URL MinIO (ADR-011): ссылка ведёт на
same-origin ``/api/v1/media/<token>``. Эндпоинт — единая точка выдачи такой ссылки для
фрагмента записи (EVIDENCE) и снимка личности (IDENTITY): право, область экзамена, статус
объекта и аудит — те же, что у ``…/evidence/{id}/download-url`` и
``…/identity-checks/{id}/download-url``. Загрузка идёт только через API (проверка размера,
SHA-256 и сигнатуры), поэтому presign для записи не выдаётся.
"""

from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.dependencies import Principal, current_principal
from app.errors import api_error
from app.evidence_api import create_evidence_download_url
from app.identity_api import identity_check_download_url
from app.models import EvidenceArtifact, IdentityCheck
from app.processing_policy import require_server_media
from app.schemas import EvidenceDownloadResponse

router = APIRouter(tags=["media"])
REQUIRED_PERMISSION = {"EVIDENCE": "proctoring.review", "IDENTITY": "identity.review"}


class MediaPresignRequest(BaseModel):
    kind: Literal["EVIDENCE", "IDENTITY"]
    id: str = Field(min_length=1, max_length=36)


def not_found() -> Exception:
    return api_error(404, "MEDIA_NOT_FOUND", "Media not found")


@router.post("/media/presign", response_model=EvidenceDownloadResponse)
async def presign_media(
    payload: MediaPresignRequest,
    request: Request,
    principal: Principal = Depends(current_principal),
    db: AsyncSession = Depends(get_db),
) -> EvidenceDownloadResponse:
    require_server_media()
    if REQUIRED_PERMISSION[payload.kind] not in principal.permissions:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Forbidden")
    model = EvidenceArtifact if payload.kind == "EVIDENCE" else IdentityCheck
    session_id = await db.scalar(
        select(model.session_id).where(
            model.id == payload.id, model.organization_id == principal.organization_id
        )
    )
    if session_id is None:
        raise not_found()
    if payload.kind == "EVIDENCE":
        return await create_evidence_download_url(session_id, payload.id, request, principal, db)
    return await identity_check_download_url(session_id, payload.id, request, principal, db)
