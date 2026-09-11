"""Публикация доменных событий в WebSocket-каналы (ТЗ §18). Используется сервисами и worker."""

from __future__ import annotations

import json
from typing import Any

from ..core.config import settings
from .hub import channel_exam, channel_org, channel_session, envelope, hub


async def publish_event(
    event_type: str,
    data: dict[str, Any],
    *,
    session_id: str | None = None,
    exam_id: str | None = None,
    organization_id: str | None = None,
    to_session: bool = True,
    to_exam: bool = True,
) -> None:
    msg = envelope(event_type, data, session_id=session_id, exam_id=exam_id)
    if session_id and to_session:
        await hub.publish(channel_session(session_id), msg)
    if exam_id and to_exam:
        await hub.publish(channel_exam(exam_id), msg)
    if organization_id and event_type in {"session.terminated", "incident.created"}:
        await hub.publish(channel_org(organization_id), msg)


def publish_event_sync(
    event_type: str,
    data: dict[str, Any],
    *,
    session_id: str | None = None,
    exam_id: str | None = None,
) -> None:
    """Синхронная публикация из Celery worker через Redis."""
    if not settings.redis_url:
        return
    import redis

    msg = envelope(event_type, data, session_id=session_id, exam_id=exam_id)
    raw = json.dumps(msg, ensure_ascii=False, default=str)
    client = redis.Redis.from_url(settings.redis_url)
    try:
        if session_id:
            client.publish(channel_session(session_id), raw)
        if exam_id:
            client.publish(channel_exam(exam_id), raw)
    finally:
        client.close()
