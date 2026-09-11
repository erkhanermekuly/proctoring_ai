"""WebSocket-маршруты (ТЗ §18): сессия студента и консоль проктора."""

from __future__ import annotations

import asyncio
import contextlib
from typing import Any

from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from sqlalchemy import select

from ..api.deps import build_current_user, load_user
from ..core.config import settings
from ..core.db import get_session_factory
from ..core.errors import AppError
from ..core.rbac import Perm
from ..core.security import decode_token
from ..core.states import SessionStatus
from ..core.time import epoch, iso, utcnow
from ..models.exam import Exam, ExamSession
from ..services import session_runtime
from .hub import channel_exam, channel_org, channel_session, envelope, hub
from .live import LiveRelay

router = APIRouter()


async def _authenticate(ws: WebSocket) -> dict[str, Any] | None:
    """Первое сообщение — {"type":"auth","token":...}; токен не передаётся в query (не попадает в логи)."""
    try:
        first = await asyncio.wait_for(ws.receive_json(), timeout=settings.ws_auth_timeout_seconds)
    except TimeoutError:
        await ws.close(code=4401, reason="auth timeout")
        return None
    except WebSocketDisconnect:
        return None
    if not isinstance(first, dict) or first.get("type") != "auth" or not first.get("token"):
        await ws.close(code=4401, reason="auth required")
        return None
    try:
        return decode_token(str(first["token"]), "access")
    except AppError:
        await ws.close(code=4401, reason="invalid token")
        return None


def _time_sync(session: ExamSession) -> dict[str, Any]:
    now = utcnow()
    remaining = None
    if session.deadline_at:
        remaining = max(0, int((epoch(session.deadline_at) or 0) - (epoch(now) or 0)))
    return {"server_time": iso(now), "deadline_at": iso(session.deadline_at), "remaining_seconds": remaining, "status": session.status.value}


@router.websocket("/ws/sessions/{session_id}")
async def session_socket(ws: WebSocket, session_id: str) -> None:
    await ws.accept()
    payload = await _authenticate(ws)
    if payload is None:
        return
    factory = get_session_factory()
    async with factory() as db:
        user = await load_user(db, str(payload.get("sub")))
        session = (await db.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one_or_none()
        if user is None or not user.is_active or session is None:
            await ws.close(code=4404, reason="not found")
            return
        cu = build_current_user(user, mfa_passed=bool(payload.get("mfa")))
        is_owner = session.user_id == cu.id
        if not is_owner and not (cu.has(Perm.PROCTOR_LIVE) and session.organization_id == cu.organization_id):
            await ws.close(code=4403, reason="forbidden")
            return
        exam_id = session.exam_id
        live = LiveRelay(session_id=session_id, exam_id=exam_id, user=cu, is_owner=is_owner)
        await hub.join(ws, channel_session(session_id), label="session")
        await hub.send(ws, envelope("auth.ok", {"user_id": cu.id, "server_time": iso(utcnow()), "role": "owner" if is_owner else "observer"}, session_id=session_id, exam_id=exam_id))
        await hub.send(ws, envelope("exam.time_sync", _time_sync(session), session_id=session_id, exam_id=exam_id))

    async def _ticker() -> None:
        while True:
            await asyncio.sleep(settings.time_sync_interval_seconds)
            async with factory() as db2:
                s = (await db2.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one_or_none()
                if s is None:
                    return
                await hub.send(ws, envelope("exam.time_sync", _time_sync(s), session_id=session_id, exam_id=exam_id))

    ticker = asyncio.create_task(_ticker())
    try:
        while True:
            msg = await ws.receive_json()
            if not isinstance(msg, dict):
                continue
            mtype = msg.get("type")
            data = msg.get("data") or {}
            if mtype == "ping":
                await hub.send(ws, envelope("pong", {}, session_id=session_id, exam_id=exam_id))
            elif await live.handle(ws, str(mtype), data):
                pass  # live-наблюдение: сигналинг WebRTC и запасные кадры (ws/live.py)
            elif mtype == "time.request":
                async with factory() as db3:
                    s = (await db3.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one()
                    await hub.send(ws, envelope("exam.time_sync", _time_sync(s), session_id=session_id, exam_id=exam_id))
            elif mtype == "heartbeat" and is_owner:
                async with factory() as db4:
                    s = (await db4.execute(select(ExamSession).where(ExamSession.id == session_id)).with_for_update() if False else await db4.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one()
                    ack = await session_runtime.process_heartbeat(db4, s, seq=int(data.get("seq", 0)), last_event_seq=data.get("last_event_seq"), client_time=data.get("client_time"))
                    await db4.commit()
                await hub.send(ws, envelope("heartbeat.ack", ack, session_id=session_id, exam_id=exam_id))
            elif mtype == "sensor.status" and is_owner:
                async with factory() as db5:
                    s = (await db5.execute(select(ExamSession).where(ExamSession.id == session_id))).scalar_one()
                    status = await session_runtime.update_sensor_status(db5, s, data)
                    await db5.commit()
                await hub.publish(channel_exam(exam_id), envelope("sensor.status", status, session_id=session_id, exam_id=exam_id))
            else:
                await hub.send(ws, envelope("error", {"code": "unknown_message", "message": str(mtype)}, session_id=session_id, exam_id=exam_id))
    except WebSocketDisconnect:
        pass
    except Exception:  # noqa: BLE001
        with contextlib.suppress(Exception):
            await ws.close(code=1011)
    finally:
        ticker.cancel()
        with contextlib.suppress(Exception):
            await live.close()
        await hub.leave(ws)


@router.websocket("/ws/proctor")
async def proctor_socket(ws: WebSocket, exam_id: str | None = Query(default=None)) -> None:
    await ws.accept()
    payload = await _authenticate(ws)
    if payload is None:
        return
    factory = get_session_factory()
    async with factory() as db:
        user = await load_user(db, str(payload.get("sub")))
        if user is None or not user.is_active:
            await ws.close(code=4404, reason="not found")
            return
        cu = build_current_user(user, mfa_passed=bool(payload.get("mfa")))
        if not cu.has_any(Perm.PROCTOR_LIVE, Perm.INCIDENTS_REVIEW, Perm.MONITORING_READ):
            await ws.close(code=4403, reason="forbidden")
            return
        channels: list[str] = []
        if exam_id:
            exam = (await db.execute(select(Exam).where(Exam.id == exam_id))).scalar_one_or_none()
            if exam is None or exam.organization_id != cu.organization_id:
                await ws.close(code=4404, reason="exam not found")
                return
            channels.append(channel_exam(exam_id))
        else:
            channels.append(channel_org(cu.organization_id))
        await hub.join(ws, *channels, label="proctor")
        await hub.send(ws, envelope("auth.ok", {"user_id": cu.id, "server_time": iso(utcnow()), "channels": channels}, exam_id=exam_id))
    try:
        while True:
            msg = await ws.receive_json()
            if isinstance(msg, dict) and msg.get("type") == "ping":
                await hub.send(ws, envelope("pong", {}, exam_id=exam_id))
    except WebSocketDisconnect:
        pass
    except Exception:  # noqa: BLE001
        with contextlib.suppress(Exception):
            await ws.close(code=1011)
    finally:
        await hub.leave(ws)


__all__ = ["router", "SessionStatus"]
