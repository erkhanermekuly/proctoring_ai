"""Общие шаги тестов домена прокторинга: сессия, события, evidence, сотрудники экзамена."""

import asyncio
import hashlib
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timedelta
from typing import Any

from fastapi.testclient import TestClient
from sqlalchemy import event as sa_event
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, event, iso, start_session

WEBM_HEADER = b"\x1a\x45\xdf\xa3"
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 64 + b"\xff\xd9"


def running_session(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    *,
    student_id: str = "student-a",
    **exam_options: Any,
) -> dict[str, str]:
    exam = create_published_exam(client, teacher_tokens, with_essay=False, **exam_options)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], student_id)
    started = start_session(client, student_tokens, assignment_id)
    return {**exam, "session_id": started["session_id"], "status": started["status"]}


def add_staff(
    client: TestClient, teacher_tokens: dict[str, str], exam_id: str, user_id: str, role: str
) -> None:
    response = client.post(
        f"/api/v1/exams/{exam_id}/staff",
        headers=bearer(teacher_tokens),
        json={"user_ids": [user_id], "role": role},
    )
    assert response.status_code in {200, 201}, response.text


def post_events(client: TestClient, tokens: dict[str, str], session_id: str, *events: dict):  # noqa: ANN201
    return client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(tokens),
        json={"events": list(events)},
    )


def ai_event(sequence: int, event_type: str, **extra: Any) -> dict:
    options = {"source": "client_ai", "confidence": 0.9, "quality_score": 0.9, **extra}
    return event(sequence, event_type, **options)


def create_clip(
    client: TestClient,
    tokens: dict[str, str],
    session_id: str,
    *,
    key: str,
    triggers: list[str],
    body: bytes = WEBM_HEADER + b"clip-body",
    started_at=None,  # noqa: ANN001
):  # noqa: ANN201
    start = started_at or utc_now() - timedelta(seconds=7)
    return client.post(
        f"/api/v1/sessions/{session_id}/evidence",
        headers=bearer(tokens),
        json={
            "idempotency_key": key,
            "media_type": "video/webm",
            "codec": "VP9",
            "sha256": hashlib.sha256(body).hexdigest(),
            "size_bytes": len(body),
            "duration_ms": 14_000,
            "started_at": iso(start),
            "ended_at": iso(start + timedelta(seconds=14)),
            "trigger_event_ids": triggers,
        },
    )


def upload_clip(
    client: TestClient, tokens: dict[str, str], session_id: str, evidence_id: str, body: bytes
):  # noqa: ANN201
    return client.put(
        f"/api/v1/sessions/{session_id}/evidence/{evidence_id}/content",
        headers={**bearer(tokens), "Content-Type": "video/webm"},
        content=body,
    )


def review(client: TestClient, tokens: dict[str, str], incident_id: str, decision: str, key: str):  # noqa: ANN201
    return client.post(
        f"/api/v1/incidents/{incident_id}/review",
        headers=bearer(tokens),
        json={
            "decision": decision,
            "rationale": "Решение принято по записи и событиям инцидента.",
            "idempotency_key": key,
        },
    )


def run(coroutine):  # noqa: ANN001, ANN201
    return asyncio.run(coroutine)


@contextmanager
def count_statements(factory: async_sessionmaker[AsyncSession]) -> Iterator[list[str]]:
    """Считает SQL-выражения, выполненные через engine фабрики тестовых сессий."""
    engine = factory.kw["bind"]
    statements: list[str] = []

    def listener(conn, cursor, statement, parameters, context, executemany):  # noqa: ANN001, ARG001
        statements.append(statement)

    sa_event.listen(engine.sync_engine, "before_cursor_execute", listener)
    try:
        yield statements
    finally:
        sa_event.remove(engine.sync_engine, "before_cursor_execute", listener)
