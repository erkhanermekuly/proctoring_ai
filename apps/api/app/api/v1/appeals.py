"""Апелляции (ТЗ §4, §7)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.rbac import Perm
from ...schemas.appeals import AppealCreate, AppealDecisionIn, AppealDetail, AppealOut
from ...schemas.common import Page
from ...services import appeals as svc
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/appeals", tags=["appeals"])


@router.post("", response_model=AppealOut, status_code=201)
async def create(body: AppealCreate, user: CurrentUser = Depends(require(Perm.APPEALS_SUBMIT)), db: AsyncSession = Depends(get_db, scope="function")) -> AppealOut:
    return AppealOut.model_validate(await svc.create(db, user, body))


@router.get("", response_model=Page[AppealOut])
async def list_appeals(status: str | None = None, exam_id: str | None = None, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=500), user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> Page[AppealOut]:
    rows, total = await svc.list_appeals(db, user, status=status, exam_id=exam_id, page=page, page_size=page_size)
    return Page(items=[AppealOut.model_validate(a) for a in rows], total=total, page=page, page_size=page_size)


@router.get("/{appeal_id}", response_model=AppealDetail)
async def detail(appeal_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> AppealDetail:
    return AppealDetail(**await svc.detail(db, user, appeal_id))


@router.patch("/{appeal_id}", response_model=AppealOut)
async def decide(appeal_id: str, body: AppealDecisionIn, user: CurrentUser = Depends(require(Perm.APPEALS_DECIDE)), db: AsyncSession = Depends(get_db, scope="function")) -> AppealOut:
    appeal = await svc.get(db, user, appeal_id)
    return AppealOut.model_validate(await svc.decide(db, user, appeal, body))
