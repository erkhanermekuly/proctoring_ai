"""Живой просмотр камеры и экрана студента проктором (WebRTC): сервер только пересылает сигналы.

Видео идёт напрямую из браузера студента в браузер проверяющего (peer-to-peer, шифрование
DTLS-SRTP) и на сервере не проходит, не записывается и не хранится — постоянного видеопотока на
сервер по-прежнему нет (ADR-001). Звук в живой просмотр не передаётся.

Сигнализация — два REST-вызова, сообщения уходят в WebSocket-канал другой стороны
(``live.signal``):

- ``POST /sessions/{id}/live/signal`` — проверяющий с ``proctoring.control`` в области экзамена:
  ``request`` (начать просмотр), ``answer``, ``candidate``, ``stop``. Только идущая попытка
  (IN_PROGRESS / TEMP_OFFLINE) и не в режиме «Проверка по записи» (409
  ``LIVE_PROCTORING_DISABLED``). Начало просмотра пишется в аудит (``proctor.live_view_started``),
  студент видит, что его камеру смотрят.
- ``POST /me/sessions/{id}/live/signal`` — студент своей попытки: ``offer``, ``candidate``,
  ``stop``, ``unavailable`` (камеры нет).

``viewer_id`` — случайный идентификатор вкладки проверяющего: одну попытку могут смотреть
несколько сотрудников, каждый со своим соединением. STUN/TURN-серверы задаёт
``LIVE_ICE_SERVERS`` (JSON-массив RTCIceServer); по умолчанию пусто — соединение в локальной сети
вуза.
"""

import json
from typing import Any, Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_session, owned_session
from app.broker import publish_session_event
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, current_principal, require_permission
from app.errors import api_error
from app.models import ACTIVE_SESSION_STATUSES, ExamSession
from app.processing_policy import require_server_media
from app.proctoring_mode import ensure_live_proctoring
from app.schemas_exams import error_responses

router = APIRouter(tags=["live view"])
MAX_SIGNAL_BYTES = 32 * 1024


class LiveSignalRequest(BaseModel):
    viewer_id: str = Field(min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")
    kind: str = Field(min_length=3, max_length=20)
    # SDP (offer/answer) или ICE-кандидат; содержимое сервер не разбирает, только ограничивает.
    data: dict[str, Any] | None = None


class StaffSignalRequest(LiveSignalRequest):
    kind: Literal["request", "answer", "candidate", "stop"]


class StudentSignalRequest(LiveSignalRequest):
    kind: Literal["offer", "candidate", "stop", "unavailable"]


class LiveConfigResponse(BaseModel):
    enabled: bool
    ice_servers: list[dict[str, Any]]


def ice_servers() -> list[dict[str, Any]]:
    raw = get_settings().live_ice_servers.strip()
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except ValueError:
        return []
    return [item for item in parsed if isinstance(item, dict)] if isinstance(parsed, list) else []


def live_config() -> LiveConfigResponse:
    return LiveConfigResponse(enabled=get_settings().live_view_enabled, ice_servers=ice_servers())


def ensure_signal(session: ExamSession, payload: LiveSignalRequest) -> None:
    if not get_settings().live_view_enabled:
        raise api_error(409, "LIVE_VIEW_DISABLED", "Live view is disabled on this server")
    if session.status not in ACTIVE_SESSION_STATUSES:
        raise api_error(
            409, "SESSION_NOT_ACTIVE", "The attempt is not running", status=session.status
        )
    if len(json.dumps(payload.data or {})) > MAX_SIGNAL_BYTES:
        raise api_error(413, "LIVE_SIGNAL_TOO_LARGE", "Signal payload is too large")


@router.get("/live/config", response_model=LiveConfigResponse)
async def get_live_config(_: Principal = Depends(current_principal)) -> LiveConfigResponse:
    return live_config()


@router.post(
    "/sessions/{session_id}/live/signal",
    response_model=LiveConfigResponse,
    responses=error_responses(
        {409: ["SESSION_NOT_ACTIVE", "LIVE_PROCTORING_DISABLED", "LIVE_VIEW_DISABLED"]}
    ),
)
async def staff_signal(
    session_id: str,
    payload: StaffSignalRequest,
    request: Request,
    principal: Principal = Depends(require_permission("proctoring.control")),
    db: AsyncSession = Depends(get_db),
) -> LiveConfigResponse:
    session = await authorize_session(db, principal, session_id)
    require_server_media(session)
    ensure_signal(session, payload)
    ensure_live_proctoring(session)
    viewer_name = principal.user.full_name
    if payload.kind == "request":
        add_audit_log(
            db,
            request=request,
            action="proctor.live_view_started",
            object_type="exam_session",
            object_id=session_id,
            organization_id=principal.organization_id,
            actor_id=principal.user.id,
            new_values={"viewer_id": payload.viewer_id},
        )
        await db.commit()
    await publish_session_event(
        session_id,
        "live.signal",
        {
            "viewer_id": payload.viewer_id,
            "kind": payload.kind,
            "data": payload.data,
            "viewer_name": viewer_name,
        },
        audience="student",
    )
    return live_config()


@router.post(
    "/me/sessions/{session_id}/live/signal",
    status_code=204,
    responses=error_responses({409: ["SESSION_NOT_ACTIVE", "LIVE_VIEW_DISABLED"]}),
)
async def student_signal(
    session_id: str,
    payload: StudentSignalRequest,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> None:
    session = await owned_session(db, session_id, principal)
    require_server_media(session)
    ensure_signal(session, payload)
    await publish_session_event(
        session_id,
        "live.signal",
        {"viewer_id": payload.viewer_id, "kind": payload.kind, "data": payload.data},
        audience="review",
    )
