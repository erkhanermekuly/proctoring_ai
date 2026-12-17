"""WebSocket-канал сессии.

Студент получает служебные сообщения (статус, уведомления, сообщения проктора), проверяющий —
риск, инциденты и состояние устройств. Первое сообщение — ``{"type": "auth",
"access_token"}``; любое другое (не объект, бинарный кадр, неверный JSON) закрывает соединение
кодом 4401. Токен перепроверяется периодически: после logout, смены роли или истечения
access-токена соединение закрывается кодом 4401.
"""

import asyncio
import json
import logging
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from sqlalchemy import select

from app.authz import accessible_exam_filter
from app.broker import Subscription, get_broker, iso_z, review_channel, student_channel
from app.config import get_settings
from app.db import get_session_factory
from app.dependencies import load_principal_from_claims
from app.metrics import track_ws_subscription
from app.models import Exam, ExamSession
from app.security import TokenError, decode_token
from app.timeutils import utc_now
from app.token_denylist import is_access_token_revoked

router = APIRouter(tags=["realtime"])
logger = logging.getLogger(__name__)
AUTH_TIMEOUT_SECONDS = 10
PING_INTERVAL_SECONDS = 15
CLOSE_UNAUTHORIZED = 4401
MAX_AUTH_MESSAGE_BYTES = 8192


@dataclass(frozen=True)
class Grant:
    channel: str
    audience: str
    token_expires_at: float
    # Для студента: состояние попытки на момент подключения (exam.time_sync).
    status: str | None = None
    server_deadline: datetime | None = None


async def authorize(token: str, session_id: str) -> Grant | None:
    try:
        claims = decode_token(token, "access")
    except TokenError:
        return None
    if await is_access_token_revoked(str(claims.get("jti", ""))):
        return None
    async with get_session_factory()() as db:
        principal = await load_principal_from_claims(db, claims)
        if principal is None:
            return None
        session = await db.scalar(
            select(ExamSession).where(
                ExamSession.id == session_id,
                ExamSession.organization_id == principal.organization_id,
            )
        )
        if session is None:
            return None
        expires_at = float(claims["exp"])
        if session.student_id == principal.user.id:
            return Grant(
                student_channel(session_id),
                "student",
                expires_at,
                status=str(session.status),
                server_deadline=session.server_deadline,
            )
        if "proctoring.review" in principal.permissions:
            accessible = await db.scalar(
                select(Exam.id).where(Exam.id == session.exam_id, accessible_exam_filter(principal))
            )
            if accessible is not None:
                return Grant(review_channel(session_id), "review", expires_at)
    return None


def time_sync_message(
    session_id: str, status: str | None, server_deadline: datetime | None
) -> dict[str, Any]:
    return {
        "type": "exam.time_sync",
        "session_id": session_id,
        "payload": {
            "server_time": iso_z(utc_now()),
            "server_deadline": iso_z(server_deadline),
            "status": status,
        },
    }


async def receive_auth(websocket: WebSocket) -> str | None:
    """Токен из первого сообщения или None (не объект, не JSON, бинарный кадр, таймаут)."""
    try:
        message = await asyncio.wait_for(websocket.receive(), timeout=AUTH_TIMEOUT_SECONDS)
    except (TimeoutError, WebSocketDisconnect, RuntimeError):
        return None
    if message.get("type") != "websocket.receive":
        return None
    text = message.get("text")
    if not isinstance(text, str) or len(text) > MAX_AUTH_MESSAGE_BYTES:
        return None
    try:
        auth: Any = json.loads(text)
    except ValueError:
        return None
    if not isinstance(auth, dict) or auth.get("type") != "auth":
        return None
    token = auth.get("access_token")
    return token if isinstance(token, str) and token else None


async def close_quietly(websocket: WebSocket, code: int) -> None:
    try:
        await websocket.close(code=code)
    except (RuntimeError, WebSocketDisconnect):
        pass


@router.websocket("/ws/sessions/{session_id}")
async def session_realtime(websocket: WebSocket, session_id: str) -> None:
    await websocket.accept()
    token = await receive_auth(websocket)
    grant = await authorize(token, session_id) if token else None
    if token is None or grant is None:
        await close_quietly(websocket, CLOSE_UNAUTHORIZED)
        return
    await websocket.send_json(
        {
            "type": "auth.ok",
            "session_id": session_id,
            "audience": grant.audience,
            "server_time": iso_z(utc_now()),
        }
    )
    if grant.audience == "student":
        # ТЗ §18 exam.time_sync: серверное время и дедлайн попытки сразу после подключения
        # (далее время приходит в ping каждые PING_INTERVAL_SECONDS, дедлайн — в session.status).
        await websocket.send_json(
            time_sync_message(session_id, grant.status, grant.server_deadline)
        )
    subscription = await get_broker().subscribe(grant.channel)
    try:
        with track_ws_subscription(grant.audience):
            await pump(websocket, subscription, grant, token, session_id)
    except (WebSocketDisconnect, RuntimeError):
        return
    except Exception:  # noqa: BLE001 - соединение закрывается, ошибка уходит в лог без PII
        logger.exception("Realtime channel failed for session %s", session_id)
        return
    finally:
        await subscription.close()


async def pump(
    websocket: WebSocket, subscription: Subscription, grant: Grant, token: str, session_id: str
) -> None:
    """Пересылает сообщения канала и ping, перепроверяя токен; возврат — соединение закрыто."""
    recheck_seconds = max(1, get_settings().ws_token_recheck_seconds)
    next_check = utc_now().timestamp() + recheck_seconds
    while True:
        now = utc_now().timestamp()
        if now >= grant.token_expires_at:
            await close_quietly(websocket, CLOSE_UNAUTHORIZED)
            return
        timeout = min(PING_INTERVAL_SECONDS, grant.token_expires_at - now)
        message = await subscription.get(timeout=timeout)
        # A grant can expire or change while the broker is waiting for data.
        if utc_now().timestamp() >= next_check:
            refreshed = await authorize(token, session_id)
            if refreshed is None or refreshed.channel != grant.channel:
                await close_quietly(websocket, CLOSE_UNAUTHORIZED)
                return
            next_check = utc_now().timestamp() + recheck_seconds
        if utc_now().timestamp() >= grant.token_expires_at:
            await close_quietly(websocket, CLOSE_UNAUTHORIZED)
            return
        if message is not None:
            await websocket.send_json(message)
        else:
            # ping несёт серверное время: клиент синхронизирует часы (exam.time_sync).
            await websocket.send_json({"type": "ping", "server_time": iso_z(utc_now())})
