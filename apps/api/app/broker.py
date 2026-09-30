"""Публикация realtime-событий сессии.

Каналы разделены: студент получает только служебные сообщения, проктор — риск и
инциденты. В рантайме — Redis Pub/Sub с ОДНИМ соединением подписки на процесс: сокеты
подписываются локально, а общий читатель раздаёт сообщения по очередям (при 10k+ сокетов
отдельное соединение на каждый упиралось в maxclients Redis). In-memory брокер — в тестах.
"""

import asyncio
import json
import logging
from collections import defaultdict
from datetime import datetime
from typing import Any, Protocol

from redis.exceptions import RedisError

from app.redis_client import get_redis
from app.timeutils import as_utc

logger = logging.getLogger(__name__)
LOCAL_QUEUE_SIZE = 256
READ_TIMEOUT_SECONDS = 1.0
MAX_BACKOFF_SECONDS = 10.0


def iso_z(value: datetime | None) -> str | None:
    """ISO 8601 в UTC с суффиксом Z (контракт: клиент не интерпретирует «+00:00»)."""
    if value is None:
        return None
    return as_utc(value).isoformat().replace("+00:00", "Z")


def student_channel(session_id: str) -> str:
    return f"session:{session_id}:student"


def review_channel(session_id: str) -> str:
    return f"session:{session_id}:review"


class Subscription(Protocol):
    async def get(self, timeout: float) -> dict[str, Any] | None: ...
    async def close(self) -> None: ...


class Broker(Protocol):
    async def publish(self, channel: str, message: dict[str, Any]) -> None: ...
    async def subscribe(self, channel: str) -> Subscription: ...


class _LocalSubscription:
    """Очередь одного сокета. Переполнение (медленный клиент) вытесняет старые сообщения."""

    def __init__(self, broker: "RedisBroker", channel: str) -> None:
        self._broker = broker
        self.channel = channel
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=LOCAL_QUEUE_SIZE)
        self._closed = False

    def deliver(self, message: dict[str, Any]) -> None:
        if self._closed:
            return
        if self.queue.full():
            try:
                self.queue.get_nowait()
            except asyncio.QueueEmpty:
                pass
        self.queue.put_nowait(message)

    async def get(self, timeout: float) -> dict[str, Any] | None:
        try:
            return await asyncio.wait_for(self.queue.get(), timeout)
        except TimeoutError:
            return None

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        await self._broker.release(self)


class RedisBroker:
    def __init__(self) -> None:
        self._listeners: defaultdict[str, set[_LocalSubscription]] = defaultdict(set)
        self._pubsub: Any = None
        self._reader: asyncio.Task[None] | None = None
        self._lock = asyncio.Lock()

    async def publish(self, channel: str, message: dict[str, Any]) -> None:
        try:
            await get_redis().publish(channel, json.dumps(message, ensure_ascii=False))
        except RedisError:
            logger.warning("Realtime publish skipped: Redis unavailable")

    async def subscribe(self, channel: str) -> Subscription:
        subscription = _LocalSubscription(self, channel)
        async with self._lock:
            first = not self._listeners[channel]
            self._listeners[channel].add(subscription)
            if first:
                try:
                    await self._ensure_pubsub().subscribe(channel)
                except (RedisError, OSError):
                    # Читатель переподпишет все каналы после восстановления Redis.
                    logger.warning("Realtime subscribe deferred: Redis unavailable")
            self._ensure_reader()
        return subscription

    async def release(self, subscription: _LocalSubscription) -> None:
        async with self._lock:
            listeners = self._listeners.get(subscription.channel)
            if listeners is None:
                return
            listeners.discard(subscription)
            if listeners:
                return
            del self._listeners[subscription.channel]
            if self._pubsub is not None:
                try:
                    await self._pubsub.unsubscribe(subscription.channel)
                except (RedisError, OSError):
                    logger.warning("Realtime unsubscribe failed: Redis unavailable")

    def _ensure_pubsub(self) -> Any:
        if self._pubsub is None:
            self._pubsub = get_redis().pubsub()
        return self._pubsub

    def _ensure_reader(self) -> None:
        if self._reader is None or self._reader.done():
            self._reader = asyncio.get_running_loop().create_task(self._read_loop())

    def _dispatch(self, raw: dict[str, Any]) -> None:
        channel = raw.get("channel")
        channel = channel.decode() if isinstance(channel, bytes) else str(channel)
        data = raw.get("data")
        text = data.decode() if isinstance(data, bytes) else str(data)
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            return
        if not isinstance(parsed, dict):
            return
        for subscription in list(self._listeners.get(channel, ())):
            subscription.deliver(parsed)

    async def _reset_pubsub(self) -> None:
        async with self._lock:
            old, self._pubsub = self._pubsub, None
            if old is not None:
                try:
                    await old.aclose()
                except (RedisError, OSError):
                    pass
            channels = list(self._listeners)
            if channels:
                await self._ensure_pubsub().subscribe(*channels)

    async def _read_loop(self) -> None:
        backoff = 0.5
        while self._listeners:
            try:
                pubsub = self._pubsub
                if pubsub is None or not pubsub.subscribed:
                    await self._reset_pubsub()
                    pubsub = self._pubsub
                message = await pubsub.get_message(
                    ignore_subscribe_messages=True, timeout=READ_TIMEOUT_SECONDS
                )
                backoff = 0.5
                if message:
                    self._dispatch(message)
            except asyncio.CancelledError:
                raise
            except (RedisError, OSError, RuntimeError, AttributeError):
                logger.warning("Realtime reader lost Redis connection; reconnecting")
                await asyncio.sleep(backoff)
                backoff = min(MAX_BACKOFF_SECONDS, backoff * 2)
                try:
                    await self._reset_pubsub()
                except (RedisError, OSError):
                    continue
        self._reader = None


class _MemorySubscription:
    def __init__(self, broker: "MemoryBroker", channel: str) -> None:
        self._broker = broker
        self._channel = channel
        self.loop = asyncio.get_running_loop()
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    def deliver(self, message: dict[str, Any]) -> None:
        """Доставка из любого потока/цикла событий (тесты публикуют из другого loop)."""
        try:
            current = asyncio.get_running_loop()
        except RuntimeError:
            current = None
        if current is self.loop:
            self.queue.put_nowait(message)
        else:
            self.loop.call_soon_threadsafe(self.queue.put_nowait, message)

    async def get(self, timeout: float) -> dict[str, Any] | None:
        try:
            return await asyncio.wait_for(self.queue.get(), timeout)
        except TimeoutError:
            return None

    async def close(self) -> None:
        self._broker.subscriptions[self._channel].discard(self)


class MemoryBroker:
    def __init__(self) -> None:
        self.subscriptions: defaultdict[str, set[_MemorySubscription]] = defaultdict(set)
        self.published: list[tuple[str, dict[str, Any]]] = []

    async def publish(self, channel: str, message: dict[str, Any]) -> None:
        self.published.append((channel, message))
        for subscription in list(self.subscriptions[channel]):
            subscription.deliver(message)

    async def subscribe(self, channel: str) -> Subscription:
        subscription = _MemorySubscription(self, channel)
        self.subscriptions[channel].add(subscription)
        return subscription


_broker: Broker | None = None


def get_broker() -> Broker:
    global _broker
    if _broker is None:
        _broker = RedisBroker()
    return _broker


def set_broker(broker: Broker | None) -> None:
    """Подмена брокера (тесты, локальный запуск без Redis)."""
    global _broker
    _broker = broker


async def publish_session_event(
    session_id: str, event_type: str, payload: dict[str, Any], *, audience: str
) -> None:
    channel = student_channel(session_id) if audience == "student" else review_channel(session_id)
    await get_broker().publish(
        channel, {"type": event_type, "session_id": session_id, "payload": payload}
    )


async def publish_to_both(session_id: str, event_type: str, payload: dict[str, Any]) -> None:
    await publish_session_event(session_id, event_type, payload, audience="student")
    await publish_session_event(session_id, event_type, payload, audience="review")
