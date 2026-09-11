"""Audit log: просмотр, экспорт, проверка hash-chain (ТЗ §10, §22, §28)."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, Query
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.audit import AuditLogOut, AuditVerifyOut
from ...schemas.common import Page
from ...services import audit_query as svc
from ..deps import CurrentUser, require

router = APIRouter(prefix="/audit", tags=["audit"])


@router.get("", response_model=Page[AuditLogOut])
async def list_audit(action: str | None = None, object_type: str | None = None, object_id: str | None = None, actor_id: str | None = None, since: datetime | None = None, until: datetime | None = None, search: str | None = None, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=500), user: CurrentUser = Depends(require(Perm.AUDIT_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> Page[AuditLogOut]:
    rows, total = await svc.list_audit(db, user, page=page, page_size=page_size, action=action, object_type=object_type, object_id=object_id, actor_id=actor_id, since=since, until=until, search=search)
    return Page(items=[AuditLogOut.model_validate(r) for r in rows], total=total, page=page, page_size=page_size)


@router.get("/export")
async def export_audit(format: str = Query("csv", pattern="^(csv|json)$"), action: str | None = None, object_type: str | None = None, object_id: str | None = None, actor_id: str | None = None, since: datetime | None = None, until: datetime | None = None, search: str | None = None, limit: int = Query(10000, ge=1, le=50000), user: CurrentUser = Depends(require(Perm.AUDIT_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> Response:
    await check_rate_limit("admin", user.id)
    content, ctype, name = await svc.export_audit(db, user, fmt=format, limit=limit, action=action, object_type=object_type, object_id=object_id, actor_id=actor_id, since=since, until=until, search=search)
    return Response(content=content, media_type=ctype, headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.get("/verify", response_model=AuditVerifyOut)
async def verify(limit: int = Query(100000, ge=1, le=1_000_000), user: CurrentUser = Depends(require(Perm.AUDIT_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> AuditVerifyOut:
    return AuditVerifyOut(**await svc.verify(db, user, limit=limit))
