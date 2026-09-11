"""Уведомления пользователя и массовая рассылка (ТЗ §17 Notification)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.common import OkResponse, Page
from ...schemas.notifications import NotificationOut, NotificationSendIn, NotificationSendOut
from ...services import notifications as svc
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/notifications", tags=["notifications"])


@router.get("", response_model=Page[NotificationOut])
async def list_mine(unread_only: bool = False, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=200), user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> Page[NotificationOut]:
    rows, total = await svc.list_mine(db, user, unread_only=unread_only, page=page, page_size=page_size)
    return Page(items=[NotificationOut.model_validate(n) for n in rows], total=total, page=page, page_size=page_size)


@router.post("/read-all", response_model=OkResponse)
async def read_all(user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    n = await svc.mark_all_read(db, user)
    return OkResponse(message="Уведомления прочитаны", data={"updated": n})


@router.post("/send", response_model=NotificationSendOut)
async def send(body: NotificationSendIn, user: CurrentUser = Depends(require(Perm.NOTIFICATIONS_SEND)), db: AsyncSession = Depends(get_db, scope="function")) -> NotificationSendOut:
    await check_rate_limit("admin", user.id)
    rows = await svc.send_bulk(db, user, user_ids=body.user_ids, group_ids=body.group_ids, channel=body.channel, subject=body.subject, body=body.body)
    return NotificationSendOut(queued=len(rows), notification_ids=[n.id for n in rows])


@router.post("/{notification_id}/read", response_model=NotificationOut)
async def mark_read(notification_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> NotificationOut:
    return NotificationOut.model_validate(await svc.mark_read(db, user, notification_id))
