"""WebSocket hub: локальные соединения + Redis Pub/Sub между репликами (ТЗ §18, ADR-006)."""

from __future__ import annotations

import asyncio
import json
import uuid
from collections import defaultdict
from typing import Any

from starlette.websockets import WebSocket, WebSocketState

from ..core import metrics
from ..core.logging import correlation_id_var, get_logger
from ..core.redis import get_redis
from ..core.time import iso, utcnow

log = get_logger("ws")


def channel_session(session_id: str) -> str:
    return f"ws:session:{session_id}"


def channel_exam(exam_id: str) -> str:
    return f"ws:exam:{exam_id}"


def channel_org(org_id: str) -> str:
    return f"ws:org:{org_id}"


def envelope(event_type: str, data: dict[str, Any], *, session_id: str | None = None, exam_id: str | None = None) -> dict[str, Any]:
    return {
        "type": event_type,
        "ts": iso(utcnow()),
        "correlation_id": correlation_id_var.get() or uuid.uuid4().hex,
        "session_id": session_id,
        "exam_id": exam_id,
        "data": data,
    }


class WsHub:
    def __init__(self) -> None:
        self._channels: dict[str, set[WebSocket]] = defaultdict(set)
        self._socket_channels: dict[WebSocket, set[str]] = defaultdict(set)
        self._listener: asyncio.Task[None] | None = None
        self._pubsub = None
        self._lock = asyncio.Lock()

    # ------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        r = get_redis()
        if r is None:
            log.info("ws_hub_local_mode")
            return
        try:
            self._pubsub = r.pubsub(ignore_subscribe_messages=True)
            await self._pubsub.psubscribe("ws:*")
            self._listener = asyncio.create_task(self._listen(), name="ws-hub-listener")
            log.info("ws_hub_redis_mode")
        except Exception as exc:  # noqa: BLE001
            log.warning("ws_hub_redis_unavailable", error=str(exc))
            self._pubsub = None

    async def stop(self) -> None:
        if self._listener:
            self._listener.cancel()
            try:
                await self._listener
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
            self._listener = None
        if self._pubsub is not None:
            try:
                await self._pubsub.close()
            except Exception:  # noqa: BLE001
                pass
            self._pubsub = None

    async def _listen(self) -> None:
        assert self._pubsub is not None
        while True:
            try:
                msg = await self._pubsub.get_message(timeout=1.0)
                if msg and msg.get("type") in ("pmessage", "message"):
                    channel = msg["channel"]
                    try:
                        payload = json.loads(msg["data"])
                    except Exception:  # noqa: BLE001
                        continue
                    await self._deliver(channel, payload)
                else:
                    await asyncio.sleep(0.01)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                log.warning("ws_hub_listener_error", error=str(exc))
                await asyncio.sleep(1.0)

    # ------------------------------------------------------------ membership
    async def join(self, ws: WebSocket, *channels: str, label: str = "default") -> None:
        async with self._lock:
            for ch in channels:
                self._channels[ch].add(ws)
                self._socket_channels[ws].add(ch)
        metrics.ws_connections.labels(label).inc()
        ws.state.hub_label = label

    async def leave(self, ws: WebSocket) -> None:
        async with self._lock:
            for ch in self._socket_channels.pop(ws, set()):
                self._channels[ch].discard(ws)
                if not self._channels[ch]:
                    self._channels.pop(ch, None)
        label = getattr(ws.state, "hub_label", None)
        if label:
            metrics.ws_connections.labels(label).dec()
            ws.state.hub_label = None

    def connections(self, channel: str) -> int:
        return len(self._channels.get(channel, ()))

    # ------------------------------------------------------------- publishing
    async def publish(self, channel: str, message: dict[str, Any]) -> None:
        r = get_redis()
        if r is not None and self._pubsub is not None:
            try:
                await r.publish(channel, json.dumps(message, ensure_ascii=False, default=str))
                return
            except Exception as exc:  # noqa: BLE001
                log.warning("ws_publish_redis_failed", error=str(exc))
        await self._deliver(channel, message)

    async def _deliver(self, channel: str, message: dict[str, Any]) -> None:
        sockets = list(self._channels.get(channel, ()))
        for ws in sockets:
            try:
                if ws.client_state == WebSocketState.CONNECTED:
                    await ws.send_json(message)
            except Exception:  # noqa: BLE001
                await self.leave(ws)

    async def send(self, ws: WebSocket, message: dict[str, Any]) -> None:
        try:
            await ws.send_json(message)
        except Exception:  # noqa: BLE001
            await self.leave(ws)


hub = WsHub()
