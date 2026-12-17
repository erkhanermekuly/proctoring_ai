"""Realtime (фаза B): корректное закрытие при неверном первом сообщении и одна подписка
Redis на процесс с раздачей по локальным очередям."""

import asyncio
import json
from typing import Any

import pytest
from fastapi.testclient import TestClient

import app.broker as broker_module
from app.broker import RedisBroker, iso_z
from app.timeutils import utc_now
from tests.helpers_proctoring import running_session


@pytest.mark.parametrize(
    "first",
    [
        {"text": "[1, 2, 3]"},
        {"text": "not json"},
        {"text": '"auth"'},
        {"bytes": b"\x00\x01"},
        {"text": json.dumps({"type": "hello", "access_token": "x"})},
    ],
)
def test_invalid_first_message_closes_with_4401(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    first: dict[str, Any],
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    with client.websocket_connect(f"/api/v1/ws/sessions/{session_id}") as ws:
        if "text" in first:
            ws.send_text(first["text"])
        else:
            ws.send_bytes(first["bytes"])
        closed = ws.receive()
        assert closed["type"] == "websocket.close"
        assert closed["code"] == 4401


class FakePubSub:
    def __init__(self) -> None:
        self.commands: list[tuple[str, tuple[str, ...]]] = []
        self.channels: set[str] = set()
        self.queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    @property
    def subscribed(self) -> bool:
        return bool(self.channels)

    async def subscribe(self, *channels: str) -> None:
        self.commands.append(("SUBSCRIBE", channels))
        self.channels.update(channels)

    async def unsubscribe(self, *channels: str) -> None:
        self.commands.append(("UNSUBSCRIBE", channels))
        self.channels.difference_update(channels)

    async def get_message(self, ignore_subscribe_messages: bool, timeout: float):  # noqa: ANN201, ARG002
        try:
            return await asyncio.wait_for(self.queue.get(), timeout)
        except TimeoutError:
            return None

    async def aclose(self) -> None:
        self.channels.clear()


class FakeRedis:
    def __init__(self) -> None:
        self.pubsubs: list[FakePubSub] = []

    def pubsub(self) -> FakePubSub:
        pubsub = FakePubSub()
        self.pubsubs.append(pubsub)
        return pubsub


def test_one_redis_subscription_per_process_fans_out(monkeypatch: pytest.MonkeyPatch) -> None:
    fake = FakeRedis()
    monkeypatch.setattr(broker_module, "get_redis", lambda: fake)

    async def scenario() -> tuple[list, list, list]:
        broker = RedisBroker()
        first = await broker.subscribe("session:s1:review")
        second = await broker.subscribe("session:s1:review")
        other = await broker.subscribe("session:s2:review")
        [pubsub] = fake.pubsubs
        await pubsub.queue.put(
            {
                "type": "message",
                "channel": b"session:s1:review",
                "data": b'{"type": "risk.updated"}',
            }
        )
        received = [await first.get(1), await second.get(1), await other.get(0.05)]
        await first.close()
        after_first = list(pubsub.commands)
        await second.close()
        await other.close()
        await asyncio.sleep(0)
        return received, after_first, pubsub.commands

    received, after_first, commands = asyncio.run(scenario())
    assert received == [{"type": "risk.updated"}, {"type": "risk.updated"}, None]
    # Один SUBSCRIBE на канал для любого числа сокетов процесса.
    assert after_first == [
        ("SUBSCRIBE", ("session:s1:review",)),
        ("SUBSCRIBE", ("session:s2:review",)),
    ]
    assert ("UNSUBSCRIBE", ("session:s1:review",)) in commands
    assert len(fake.pubsubs) == 1


def test_iso_z_formats_utc_with_suffix() -> None:
    assert iso_z(utc_now()).endswith("Z")
    assert iso_z(None) is None
