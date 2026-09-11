"""Консоль проктора (ТЗ §9, §18 GET /proctor/live)."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.rbac import Perm
from ...schemas.common import OkResponse
from ...schemas.incidents import IncidentOut
from ...schemas.proctor import LiveOut, MessageIn, MessageOut, ProctorExamOut, SessionCard, TerminateIn
from ...schemas.risk import SessionRiskOut
from ...services import proctor as svc
from ...services import sessions as session_service
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/proctor", tags=["proctor"])


@router.get("/exams", response_model=list[ProctorExamOut])
async def exams(user: CurrentUser = Depends(require(Perm.PROCTOR_LIVE, Perm.INCIDENTS_REVIEW, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> list[ProctorExamOut]:
    return [ProctorExamOut(**e) for e in await svc.list_exams(db, user)]


@router.get("/live", response_model=LiveOut)
async def live(exam_id: str, status: str | None = None, min_level: str | None = None, event_type: str | None = None, include_completed: bool = False, user: CurrentUser = Depends(require(Perm.PROCTOR_LIVE, Perm.INCIDENTS_REVIEW, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> LiveOut:
    return LiveOut(**await svc.live(db, user, exam_id, status=status, min_level=min_level, event_type=event_type, include_completed=include_completed))


@router.get("/sessions/{session_id}", response_model=SessionCard)
async def card(session_id: str, user: CurrentUser = Depends(require(Perm.PROCTOR_LIVE, Perm.INCIDENTS_REVIEW, Perm.SESSIONS_READ, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> SessionCard:
    d = await svc.session_card(db, user, session_id)
    verdict = d["verdict"]
    return SessionCard(
        participant=d["participant"], exam=d["exam"], risk=SessionRiskOut.model_validate(d["risk"]).model_copy(update=verdict) if d["risk"] else None, incidents=[IncidentOut.model_validate(i) for i in d["incidents"]],
        messages=[MessageOut.model_validate(m, from_attributes=True) for m in d["messages"]], identity_checks=d["identity_checks"], media_count=d["media_count"], server_time=d["server_time"], **verdict,
    )


@router.post("/sessions/{session_id}/message", response_model=MessageOut)
async def message(session_id: str, body: MessageIn, user: CurrentUser = Depends(require(Perm.PROCTOR_MESSAGE)), db: AsyncSession = Depends(get_db, scope="function")) -> MessageOut:
    session = await session_service.get_session_for_user(db, session_id, user)
    msg = await svc.send_message(db, user, session, kind=body.kind, text=body.text, template=body.template, locale=body.locale)
    return MessageOut.model_validate(msg, from_attributes=True)


@router.get("/sessions/{session_id}/messages", response_model=list[MessageOut])
async def messages(session_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> list[MessageOut]:
    session = await session_service.get_session_for_user(db, session_id, user)
    return [MessageOut.model_validate(m, from_attributes=True) for m in await svc.list_messages(db, session)]


@router.post("/sessions/{session_id}/messages/{message_id}/read", response_model=OkResponse)
async def read_message(session_id: str, message_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    session = await session_service.get_session_for_user(db, session_id, user, staff_ok=False)
    await svc.mark_read(db, session, message_id)
    return OkResponse()


@router.get("/message-templates", response_model=dict)
async def templates(user: CurrentUser = Depends(require(Perm.PROCTOR_MESSAGE))) -> dict:  # noqa: ARG001
    return svc.MESSAGE_TEMPLATES


@router.post("/sessions/{session_id}/terminate", response_model=OkResponse)
async def terminate(session_id: str, body: TerminateIn, user: CurrentUser = Depends(require(Perm.PROCTOR_TERMINATE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    session = await session_service.get_session_for_user(db, session_id, user)
    await session_service.terminate_session(db, session, actor_id=user.id, reason=body.reason)
    return OkResponse(message="Сессия завершена проктором")
