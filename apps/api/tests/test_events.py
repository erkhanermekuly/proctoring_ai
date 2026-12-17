import asyncio
from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.broker import MemoryBroker, review_channel, student_channel
from app.models import ProctoringEvent
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, event, iso, start_session


def running_session(client: TestClient, teacher_tokens, student_tokens) -> str:  # noqa: ANN001
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    return start_session(client, student_tokens, assignment_id)["session_id"]


def test_repeated_batches_group_into_one_incident(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    broker: MemoryBroker,
) -> None:
    """Регресс: вторая пачка в пределах 15 с падала с TypeError naive/aware datetime."""
    session_id = running_session(client, teacher_tokens, student_tokens)
    first = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1), event(2, "WINDOW_BLUR")]},
    )
    assert first.status_code == 200, first.text
    second = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(3), event(4, "FULLSCREEN_EXIT")]},
    )
    assert second.status_code == 200, second.text
    assert second.json()["accepted"] == 2
    assert second.json()["last_confirmed_sequence"] == 4
    assert set(second.json()["event_ids"]) == {"3", "4"}
    incidents = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    )
    assert len(incidents.json()) == 1
    assert incidents.json()[0]["event_count"] == 4
    assert incidents.json()[0]["started_at"].endswith("Z")
    # Риск и инциденты уходят только проверяющим; студент получает служебные сообщения.
    review_messages = [m for c, m in broker.published if c == review_channel(session_id)]
    student_messages = [m for c, m in broker.published if c == student_channel(session_id)]
    review_types = {m["type"] for m in review_messages}
    assert {"risk.updated", "incident.created", "incident.updated"} <= review_types
    assert all(m["type"] not in {"risk.updated", "incident.created"} for m in student_messages)


def test_server_assigns_severity_and_stores_model_version(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)
    response = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={
            "events": [
                event(
                    1,
                    "PHONE_DETECTED",
                    source="client_ai",
                    severity="technical",
                    confidence=0.9,
                    quality_score=0.8,
                    model_version="object-v1",
                ),
                event(2, "NETWORK_LOST", severity="high"),
            ]
        },
    )
    assert response.status_code == 200, response.text

    async def stored() -> list[tuple[str, str, str | None]]:
        async with session_factory() as db:
            rows = await db.scalars(
                select(ProctoringEvent)
                .where(ProctoringEvent.session_id == session_id)
                .order_by(ProctoringEvent.sequence_number)
            )
            return [(e.event_type, e.severity, e.model_version) for e in rows]

    assert asyncio.run(stored()) == [
        ("PHONE_DETECTED", "high", "object-v1"),
        ("NETWORK_LOST", "technical", None),
    ]
    risk = client.get(f"/api/v1/sessions/{session_id}/risk", headers=bearer(teacher_tokens))
    assert risk.json()["technical_events"] == ["NETWORK_LOST"]
    assert risk.json()["score"] > 0


def test_event_timestamps_are_bounded(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)
    stale = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, started_at=iso(utc_now() - timedelta(hours=3)))]},
    )
    assert stale.status_code == 422
    assert stale.json()["detail"]["code"] == "EVENT_TIMESTAMP_OUT_OF_RANGE"
    future = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, started_at=iso(utc_now() + timedelta(hours=1)))]},
    )
    assert future.status_code == 422
    unknown = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "SOMETHING_ELSE")]},
    )
    assert unknown.status_code == 422


def test_sequence_restart_is_reported_not_swallowed(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)
    first = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1), event(2)]},
    )
    assert first.status_code == 200
    # Другой браузер начал с 1: событие отличается от сохранённого под тем же номером.
    conflict = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "COPY_PASTE")]},
    )
    assert conflict.status_code == 409
    assert conflict.json()["detail"]["code"] == "EVENT_SEQUENCE_CONFLICT"
    assert conflict.json()["detail"]["last_confirmed_sequence"] == 2
    renumbered = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(3, "COPY_PASTE")]},
    )
    assert renumbered.status_code == 200
    assert renumbered.json()["last_confirmed_sequence"] == 3


def test_payload_size_is_limited(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)
    too_big = client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, payload={"blob": "x" * 9000})]},
    )
    assert too_big.status_code == 422
    exam_question = client.get(f"/api/v1/sessions/{session_id}", headers=bearer(student_tokens))
    question_id = exam_question.json()["exam"]["questions"][0]["id"]
    huge_answer = client.patch(
        f"/api/v1/sessions/{session_id}/answers",
        headers=bearer(student_tokens),
        json={
            "question_id": question_id,
            "value": "x" * 70_000,
            "expected_version": 0,
            "idempotency_key": "answer-huge-0001",
        },
    )
    assert huge_answer.status_code == 422
