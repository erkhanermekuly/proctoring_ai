"""События и инциденты (ТЗ §18: POST /sessions/{id}/events, POST /sessions/{id}/incidents, PATCH /incidents/{id}/review)."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.errors import Forbidden
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...core.time import utcnow
from ...schemas.common import Page
from ...schemas.events import EventBatchIn, EventBatchResult, EventOut
from ...schemas.incidents import EscalateIn, IncidentDetail, IncidentOut, ManualIncidentIn, ResolveIn, ReviewIn, TimelineOut
from ...services import events as event_service
from ...services import incidents as svc
from ...services import sessions as session_service
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(tags=["incidents"])


@router.post("/sessions/{session_id}/events", response_model=EventBatchResult)
async def ingest_events(session_id: str, body: EventBatchIn, user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> EventBatchResult:
    await check_rate_limit("events", f"{user.id}:{session_id}")
    session = await session_service.get_session_for_user(db, session_id, user, staff_ok=False)
    return EventBatchResult(**await event_service.ingest(db, user, session, body))


@router.get("/sessions/{session_id}/events", response_model=list[EventOut])
async def list_events(session_id: str, event_type: str | None = None, is_technical: bool | None = None, since: datetime | None = None, until: datetime | None = None, limit: int = Query(500, ge=1, le=5000), user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> list[EventOut]:
    session = await session_service.get_session_for_user(db, session_id, user)
    if session.user_id == user.id and not user.has_any(Perm.INCIDENTS_READ, Perm.RISK_READ):
        raise Forbidden("Студенту недоступны события прокторинга")
    return [EventOut.model_validate(e) for e in await event_service.list_events(db, session, event_type=event_type, is_technical=is_technical, since=since, until=until, limit=limit)]


@router.post("/sessions/{session_id}/incidents", response_model=IncidentOut, status_code=201)
async def manual_incident(session_id: str, body: ManualIncidentIn, user: CurrentUser = Depends(require(Perm.INCIDENTS_CREATE_MANUAL)), db: AsyncSession = Depends(get_db, scope="function")) -> IncidentOut:
    session = await session_service.get_session_for_user(db, session_id, user)
    return IncidentOut.model_validate(await svc.create_manual(db, user, session, body))


@router.get("/sessions/{session_id}/incidents", response_model=list[IncidentOut])
async def session_incidents(session_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> list[IncidentOut]:
    session = await session_service.get_session_for_user(db, session_id, user)
    if session.user_id == user.id and not user.has(Perm.INCIDENTS_READ):
        # студент видит только подтверждённые инциденты (для апелляции), без факторов AI
        rows, _ = await svc.list_incidents(db, user, session_id=session.id, page_size=500)
        out = []
        for r in rows:
            if r.status.value in ("CONFIRMED", "APPEALED", "RESOLVED") and not r.is_technical:
                item = IncidentOut.model_validate(r)
                item.factors = None
                out.append(item)
        return out
    rows, _ = await svc.list_incidents(db, user, session_id=session.id, page_size=500)
    return [IncidentOut.model_validate(r) for r in rows]


@router.get("/sessions/{session_id}/timeline", response_model=TimelineOut)
async def timeline(session_id: str, user: CurrentUser = Depends(require(Perm.INCIDENTS_READ, Perm.RISK_READ, any_of=True)), db: AsyncSession = Depends(get_db, scope="function")) -> TimelineOut:
    session = await session_service.get_session_for_user(db, session_id, user)
    return TimelineOut(session_id=session.id, items=await svc.session_timeline(db, session), server_time=utcnow())


@router.get("/incidents", response_model=Page[IncidentOut])
async def list_incidents(
    exam_id: str | None = None, session_id: str | None = None, status: str | None = None, severity: str | None = None, incident_type: str | None = None, family: str | None = None,
    is_technical: bool | None = None, since: datetime | None = None, until: datetime | None = None, escalated_to: str | None = None, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=500),
    user: CurrentUser = Depends(require(Perm.INCIDENTS_READ)), db: AsyncSession = Depends(get_db, scope="function"),
) -> Page[IncidentOut]:
    rows, total = await svc.list_incidents(db, user, exam_id=exam_id, session_id=session_id, status=status, severity=severity, incident_type=incident_type, family=family, is_technical=is_technical, since=since, until=until, escalated_to=escalated_to, page=page, page_size=page_size)
    return Page(items=[IncidentOut.model_validate(r) for r in rows], total=total, page=page, page_size=page_size)


@router.get("/incidents/{incident_id}", response_model=IncidentDetail)
async def incident_detail(incident_id: str, user: CurrentUser = Depends(require(Perm.INCIDENTS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> IncidentDetail:
    d = await svc.incident_detail(db, user, incident_id)
    base = IncidentOut.model_validate(d["incident"]).model_dump()
    return IncidentDetail(**base, events=[EventOut.model_validate(e) for e in d["events"]], reviews=d["reviews"], media=d["media"], student=d["student"], session_status=d["session_status"])


@router.patch("/incidents/{incident_id}/review", response_model=IncidentOut)
async def review(incident_id: str, body: ReviewIn, user: CurrentUser = Depends(require(Perm.INCIDENTS_REVIEW)), db: AsyncSession = Depends(get_db, scope="function")) -> IncidentOut:
    inc = await svc.get_incident(db, user, incident_id)
    return IncidentOut.model_validate(await svc.review(db, user, inc, decision=body.decision, comment=body.comment, severity_override=body.severity_override))


@router.post("/incidents/{incident_id}/escalate", response_model=IncidentOut)
async def escalate(incident_id: str, body: EscalateIn, user: CurrentUser = Depends(require(Perm.INCIDENTS_ESCALATE)), db: AsyncSession = Depends(get_db, scope="function")) -> IncidentOut:
    inc = await svc.get_incident(db, user, incident_id)
    return IncidentOut.model_validate(await svc.escalate(db, user, inc, to=body.to, comment=body.comment))


@router.post("/incidents/{incident_id}/resolve", response_model=IncidentOut)
async def resolve(incident_id: str, body: ResolveIn | None = None, user: CurrentUser = Depends(require(Perm.INCIDENTS_REVIEW)), db: AsyncSession = Depends(get_db, scope="function")) -> IncidentOut:
    inc = await svc.get_incident(db, user, incident_id)
    return IncidentOut.model_validate(await svc.resolve(db, user, inc, comment=body.comment if body else None))
