"""Приём событий (фаза B): каталог, точность, границы времени, технические инциденты,
объяснимый риск и число SQL-запросов на пачку."""

from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.models import ProctoringEvent, RiskSnapshot
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import event, iso
from tests.helpers_proctoring import (
    ai_event,
    count_statements,
    post_events,
    review,
    run,
    running_session,
)


def test_catalog_rounding_and_ended_at_bounds(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    manual = post_events(client, student_tokens, session_id, event(1, "PROCTOR_MANUAL"))
    assert manual.status_code == 422
    assert manual.json()["detail"]["code"] == "EVENT_TYPE_UNKNOWN"

    future_end = post_events(
        client,
        student_tokens,
        session_id,
        event(1),
        event(2, ended_at=iso(utc_now() + timedelta(hours=2))),
    )
    assert future_end.status_code == 422
    detail = future_end.json()["detail"]
    assert detail["code"] == "EVENT_TIMESTAMP_OUT_OF_RANGE"
    assert detail["sequence_numbers"] == [2]
    assert detail["server_time"].endswith("Z") and detail["latest_allowed"].endswith("Z")

    accepted = post_events(
        client,
        student_tokens,
        session_id,
        ai_event(1, "HEAD_AWAY", confidence=0.123456789, quality_score=0.987654321),
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["server_time"].endswith("Z")

    async def stored() -> tuple[str, float, float]:
        async with session_factory() as db:
            row = await db.scalar(
                select(ProctoringEvent).where(ProctoringEvent.session_id == session_id)
            )
            return row.severity, float(row.confidence), float(row.quality_score)

    assert run(stored()) == ("low", 0.1235, 0.9877)


def test_identical_replay_with_fractional_seconds_is_idempotent(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    """BUG-07: повтор той же пачки (доли секунды) — 200, а не EVENT_SEQUENCE_CONFLICT."""
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    started = (utc_now() - timedelta(seconds=3)).replace(microsecond=654321)
    batch = [event(1, "TAB_HIDDEN", started_at=iso(started))]
    first = post_events(client, student_tokens, session_id, *batch)
    replay = post_events(client, student_tokens, session_id, *batch)
    assert first.status_code == replay.status_code == 200
    assert replay.json()["accepted"] == 0
    assert replay.json()["event_ids"] == first.json()["event_ids"]


def test_technical_events_form_non_reviewable_incident(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    response = post_events(
        client,
        student_tokens,
        session_id,
        event(1, "NETWORK_LOST", source="sensor"),
        event(2, "TAB_HIDDEN"),
    )
    assert response.status_code == 200, response.text
    incidents = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()
    by_kind = {item["kind"]: item for item in incidents}
    assert set(by_kind) == {"TECHNICAL", "AUTO"}
    technical = by_kind["TECHNICAL"]
    assert technical["status"] == "AUTO_GROUPED" and technical["reviewable"] is False
    assert technical["primary_event_type"] == "NETWORK_LOST"
    assert by_kind["AUTO"]["reviewable"] is True
    rejected = review(client, teacher_tokens, technical["id"], "CONFIRMED", "technical-0001")
    assert rejected.status_code == 409
    assert rejected.json()["detail"]["code"] == "INCIDENT_NOT_REVIEWABLE"
    queue = client.get("/api/v1/incidents?status=NEEDS_REVIEW", headers=bearer(teacher_tokens))
    assert [item["kind"] for item in queue.json()] == ["AUTO"]


def test_phone_is_independent_of_other_high_severity_events(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    for seq, kind in enumerate(
        ["FACE_MISSING", "MULTIPLE_FACES", "PHONE_DETECTED", "MULTIPLE_FACES"], 1
    ):
        post_events(client, student_tokens, session_id, ai_event(seq, kind))
    incidents = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()
    assert len(incidents) == 2
    by_type = {item["primary_event_type"]: item for item in incidents}
    assert len(by_type["MULTIPLE_FACES"]["events"]) == 3
    incident = by_type["PHONE_DETECTED"]
    assert incident["severity"] == "high"
    assert incident["status"] == "NEEDS_REVIEW"
    assert incident["title"] == "Phone Detected"
    assert [item["event_type"] for item in incident["events"]] == ["PHONE_DETECTED"]
    assert incident["student_name"] and incident["exam_title"]


def test_risk_factors_explain_score_after_technical_batch(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    """BUG-08/09: ненулевой риск всегда объяснён факторами; одна остановка экрана — один сигнал."""
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    post_events(
        client,
        student_tokens,
        session_id,
        event(1, "SCREEN_SHARE_STOP", source="sensor"),
        event(2, "SCREEN_TRACK_ENDED", source="sensor"),
    )
    risk = client.get(f"/api/v1/sessions/{session_id}/risk", headers=bearer(teacher_tokens)).json()
    assert [factor["event_type"] for factor in risk["factors"]] == ["SCREEN_SHARE_STOP"]
    score = risk["score"]
    post_events(client, student_tokens, session_id, event(3, "NETWORK_LOST", source="sensor"))
    after = client.get(f"/api/v1/sessions/{session_id}/risk", headers=bearer(teacher_tokens)).json()
    assert after["score"] == score
    assert after["technical_events"] == ["NETWORK_LOST"]
    assert abs(sum(factor["contribution"] for factor in after["factors"]) - after["score"]) < 0.001


def test_copy_paste_ignored_when_policy_allows(
    client: TestClient,
    admin_tokens: dict[str, str],
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
) -> None:
    policy = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": "Open book", "settings": {"allow_copy_paste": True}},
    )
    assert policy.status_code == 201, policy.text
    client.post(f"/api/v1/policies/{policy.json()['id']}/activate", headers=bearer(admin_tokens))
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    post_events(
        client, student_tokens, session_id, event(1, "COPY_PASTE", payload={"kind": "copy"})
    )
    risk = client.get(f"/api/v1/sessions/{session_id}/risk", headers=bearer(teacher_tokens)).json()
    assert risk["score"] == 0 and risk["factors"] == []


def test_large_batch_has_bounded_queries_and_rate_limited_snapshots(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    """A3 hot path: 200 событий — десятки SQL-выражений, а не сотни (было 810)."""
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    base = utc_now() - timedelta(seconds=60)
    events = [
        event(
            index + 1,
            "TAB_HIDDEN" if index % 2 else "WINDOW_BLUR",
            started_at=iso(base + timedelta(milliseconds=250 * index)),
        )
        for index in range(200)
    ]
    with count_statements(session_factory) as statements:
        response = post_events(client, student_tokens, session_id, *events)
    assert response.status_code == 200, response.text
    assert response.json()["accepted"] == 200
    assert len(statements) < 40, len(statements)
    for batch in range(3):
        extra = post_events(client, student_tokens, session_id, event(201 + batch, "TAB_HIDDEN"))
        assert extra.status_code == 200

    async def snapshots() -> int:
        async with session_factory() as db:
            return int(
                await db.scalar(
                    select(func.count(RiskSnapshot.id)).where(RiskSnapshot.session_id == session_id)
                )
            )

    # Четыре пачки подряд: снимок пишется при первой и при заметном изменении score.
    assert run(snapshots()) < 4


def test_replay_after_submit_is_idempotent_but_new_events_are_rejected(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    """Ответ на пачку потерялся, студент уже сдал работу: повтор — 200, новое событие — 409."""
    session_id = running_session(client, teacher_tokens, student_tokens)["session_id"]
    batch = [event(1, "TAB_HIDDEN")]
    first = post_events(client, student_tokens, session_id, *batch)
    assert first.status_code == 200
    client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    replay = post_events(client, student_tokens, session_id, *batch)
    assert replay.status_code == 200, replay.text
    assert replay.json()["event_ids"] == first.json()["event_ids"]
    fresh = post_events(client, student_tokens, session_id, event(2, "TAB_HIDDEN"))
    assert fresh.status_code == 409
