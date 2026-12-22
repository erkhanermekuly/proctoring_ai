"""An early refusal reaches the client through the gateway, and the refused body goes nowhere.

Found on the network stand (HYB-06): the API answered 403 before the body was read and closed the
connection, the gateway was still sending and turned the refusal into 502. An old client repeats
an upload after 502.
"""

import asyncio
import re
from pathlib import Path

import app.middleware as middleware
from app.config import get_settings
from app.middleware import HYBRID_FACE_ROUTES, LocalOnlyMediaMiddleware, UnreadBodyMiddleware
from tests.helpers_proctoring import run

GATEWAY = Path(__file__).resolve().parents[2] / "web" / "nginx" / "app.conf"


def exchange(app, chunks, headers=((b"content-length", b"900"),), path="/x"):
    """Messages of one request in the order they happen; None among the chunks never arrives."""
    log = []
    waiting = list(chunks)

    async def receive():
        item = waiting.pop(0) if waiting else None
        if item is None:
            await asyncio.Event().wait()
        if item == "gone":
            log.append("gone")
            return {"type": "http.disconnect"}
        log.append("chunk")
        return {"type": "http.request", "body": item, "more_body": bool(waiting)}

    async def send(message):
        if message["type"] == "http.response.start":
            log.append(message["status"])
        else:
            log.append((message.get("body", b""), message.get("more_body", False)))

    scope = {"type": "http", "method": "PUT", "path": path, "headers": list(headers)}
    run(UnreadBodyMiddleware(app)(scope, receive, send))
    return log


async def refuse(scope, receive, send):
    await send({"type": "http.response.start", "status": 403, "headers": []})
    await send({"type": "http.response.body", "body": b"no"})


def test_the_answer_goes_first_and_the_rest_of_the_body_is_discarded():
    log = exchange(refuse, [b"a", b"b", b"c"])
    assert log == [403, (b"no", True), "chunk", "chunk", "chunk", (b"", False)]
    # The gateway has the answer and closes: nothing more is awaited.
    assert exchange(refuse, [b"a", "gone", b"c"])[-2:] == ["gone", (b"", False)]


def test_a_stalled_client_does_not_hold_the_connection(monkeypatch):
    monkeypatch.setattr(middleware, "UNREAD_BODY_SECONDS", 0.05)
    assert exchange(refuse, [b"a", None, b"b"]) == [403, (b"no", True), "chunk", (b"", False)]


def test_ordinary_requests_are_not_changed():
    async def read_all(scope, receive, send):
        while (await receive()).get("more_body"):
            pass
        await refuse(scope, receive, send)

    assert exchange(read_all, [b"a", b"b"]) == ["chunk", "chunk", 403, (b"no", False)]
    assert exchange(refuse, [], headers=()) == [403, (b"no", False)]


def test_the_media_refusal_of_a_pilot_origin_is_delivered(monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")

    async def never(scope, receive, send):
        raise AssertionError("the route must not run")

    log = exchange(
        LocalOnlyMediaMiddleware(never),
        [b"\xff\xd8\xff", b"photo"],
        path="/api/v1/sessions/s1/identity-check",
    )
    assert log[0] == 403 and b"MEDIA_DISABLED" in log[1][0]
    assert log[2:] == ["chunk", "chunk", (b"", False)]


def test_the_gateway_streams_the_photo_and_keeps_no_body_in_a_file():
    text = GATEWAY.read_text(encoding="utf-8")
    blocks = re.findall(r"^location (.+?) \{\n(.*?)^\}", text, re.M | re.S)
    streamed = [
        (re.compile(where[2:]), body)
        for where, body in blocks
        if where.startswith("~ ") and "proxy_request_buffering off" in body
    ]
    for _, template in HYBRID_FACE_ROUTES:
        path = "/api/v1" + template.replace("{session_id}", "s1")
        (found,) = [body for pattern, body in streamed if pattern.search(path)]
        limit = int(re.search(r"client_max_body_size (\d+)m;", found)[1])
        # The API refuses a larger photo itself, with a code the client understands.
        assert limit * 1024 * 1024 > get_settings().identity_check_max_bytes
    # Everything else of the API: the buffer in memory is as large as the largest body.
    for name in ("/api/v1/", "/api/v1/media/"):
        block = dict(blocks)[name]
        largest = re.search(r"client_max_body_size (\w+);", block)[1]
        assert largest == re.search(r"client_body_buffer_size (\w+);", block)[1], name
