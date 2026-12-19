"""Работа идущей сессии: heartbeat (с состоянием устройств) и синхронизация после reconnect."""

from typing import Any

from fastapi import APIRouter, Body, Depends
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.authz import owned_session
from app.broker import iso_z, publish_session_event
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.metrics import record_heartbeat
from app.models import (
    ACTIVE_SESSION_STATUSES,
    ProctoringEvent,
    SessionStatus,
    StudentAnswer,
)
from app.schemas import LifecycleResponse, SessionSyncStateResponse
from app.schemas_proctoring import HeartbeatRequest
from app.session_rules import frozen_policy, lifecycle, resume_after_offline
from app.timeutils import utc_now

router = APIRouter(tags=["session runtime"])
# FPS меняется на каждом кадре (адаптивный inference): для «изменилось ли состояние»
# учитываются только дискретные поля, иначе проверяющие получали бы сообщение каждые 10 с.
SENSOR_CHANGE_FIELDS = (
    "camera",
    "microphone",
    "screen",
    "ai",
    "ai_engine",
    "fullscreen",
    "visible",
)


def sensors_changed(previous: dict[str, Any] | None, current: dict[str, Any]) -> bool:
    previous = previous or {}
    return any(previous.get(field) != current.get(field) for field in SENSOR_CHANGE_FIELDS)


async def last_confirmed_sequence(db: AsyncSession, session_id: str) -> int:
    """Последний подтверждённый клиентский номер (серверные события — отрицательные)."""
    last = await db.scalar(
        select(func.max(ProctoringEvent.sequence_number)).where(
            ProctoringEvent.session_id == session_id, ProctoringEvent.sequence_number > 0
        )
    )
    return int(last or 0)


@router.post("/sessions/{session_id}/heartbeat", response_model=LifecycleResponse)
async def heartbeat(
    session_id: str,
    payload: HeartbeatRequest | None = Body(default=None),
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> LifecycleResponse:
    session = await owned_session(db, session_id, principal, lock=True)
    if session.status not in ACTIVE_SESSION_STATUSES:
        raise api_error(
            409, "SESSION_NOT_ACTIVE", "Heartbeat is not allowed", status=session.status
        )
    now = utc_now()
    # До обновления last_heartbeat_at: по нему считается время без связи (политика PAUSE).
    recovered = await resume_after_offline(db, session, now) is not None
    session.last_heartbeat_at = now
    sensors: dict[str, Any] | None = None
    changed = False
    if payload is not None and payload.sensors is not None:
        sensors = payload.sensors.model_dump(exclude_none=True)
        changed = sensors_changed(session.sensor_status_json, sensors)
        session.sensor_status_json = sensors
        session.sensor_updated_at = now
    response = lifecycle(session)
    await db.commit()
    if sensors is not None:
        record_heartbeat(sensors)
    if recovered:
        # Проктор видит возврат из TEMP_OFFLINE сразу, а не при следующем опросе таблицы.
        await publish_session_event(
            session_id,
            "session.status",
            {
                "status": SessionStatus.IN_PROGRESS,
                "server_deadline": iso_z(response.server_deadline),
            },
            audience="review",
        )
    if sensors is not None and changed:
        await publish_session_event(
            session_id,
            "sensor.status",
            {"sensors": sensors, "updated_at": iso_z(now)},
            audience="review",
        )
    return response


@router.get("/sessions/{session_id}/sync-state", response_model=SessionSyncStateResponse)
async def sync_state(
    session_id: str,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> SessionSyncStateResponse:
    session = await owned_session(db, session_id, principal)
    versions = (
        await db.execute(
            select(StudentAnswer.question_id, StudentAnswer.version).where(
                StudentAnswer.session_id == session.id
            )
        )
    ).all()
    return SessionSyncStateResponse(
        status=session.status,
        server_time=utc_now(),
        server_deadline=session.server_deadline,
        started_at=session.started_at,
        last_confirmed_event_sequence=await last_confirmed_sequence(db, session.id),
        answer_versions={str(question_id): int(version) for question_id, version in versions},
        **frozen_policy(session),
    )
