"""Идентификация и liveness (ТЗ §12)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.errors import Forbidden
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.identity import IdentityCheckIn, IdentityCheckOut, IdentityResult
from ...services import identity as svc
from ...services import reference_photo
from ...services import sessions as session_service
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/sessions", tags=["identity"])


class ManualOverrideIn(BaseModel):
    verified: bool
    comment: str = Field(..., min_length=3, max_length=1000)


@router.post("/{session_id}/identity", response_model=IdentityResult)
async def identity_check(session_id: str, body: IdentityCheckIn, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> IdentityResult:
    await check_rate_limit("identity", user.id)
    session = await session_service.get_session_for_user(db, session_id, user, staff_ok=False)
    res = await svc.record_check(db, user, session, body)
    return IdentityResult(check=IdentityCheckOut.model_validate(res.pop("check")), **res)


@router.get("/{session_id}/identity/reference", response_class=Response)
async def identity_reference(session_id: str, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> Response:
    """Эталонное фото для сверки в браузере (ТЗ §12, §13): только владельцу сессии, с аудитом, без кэша."""
    await check_rate_limit("identity", user.id)
    session = await session_service.get_session_for_user(db, session_id, user, staff_ok=False)
    content, content_type = await reference_photo.read_for_session(db, user, session)
    return Response(content=content, media_type=content_type, headers={"Cache-Control": "no-store, private", "X-Content-Type-Options": "nosniff"})


@router.get("/{session_id}/identity", response_model=list[IdentityCheckOut])
async def identity_history(session_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> list[IdentityCheckOut]:
    session = await session_service.get_session_for_user(db, session_id, user)
    rows = await svc.list_checks(db, session)
    if session.user_id != user.id and not user.has_any(Perm.BIOMETRICS_READ, Perm.PROCTOR_LIVE, Perm.SESSIONS_READ):
        raise Forbidden("Нет доступа к данным идентификации")
    out = []
    for r in rows:
        item = IdentityCheckOut.model_validate(r)
        if not user.has(Perm.BIOMETRICS_READ) and session.user_id != user.id:
            item.capture_media_id = None
            item.reference_media_id = None
        out.append(item)
    return out


@router.post("/{session_id}/identity/override", response_model=dict)
async def identity_override(session_id: str, body: ManualOverrideIn, user: CurrentUser = Depends(require(Perm.SESSIONS_MANAGE, Perm.PROCTOR_LIVE, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> dict:
    session = await session_service.get_session_for_user(db, session_id, user)
    session = await svc.manual_override(db, user, session, verified=body.verified, comment=body.comment)
    return {"session_id": session.id, "identity_status": session.identity_status.value, "status": session.status.value}
