"""Управление сессией: датчики в heartbeat, сообщения, ручной инцидент, эскалация, завершение."""

from fastapi.testclient import TestClient
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.broker import MemoryBroker, review_channel, student_channel
from app.models import AuditLog, ExamSession, SessionStatus
from tests.conftest import bearer
from tests.helpers import event
from tests.helpers_proctoring import add_staff, post_events, run, running_session

SENSORS = {
    "camera": "active",
    "microphone": "active",
    "screen": "not_required",
    "ai": "active",
    "ai_engine": "mediapipe",
    "fps": 7.345,
    "fullscreen": True,
    "visible": True,
}


def messages_of(broker: MemoryBroker, channel: str, kind: str) -> list[dict]:
    return [
        message for name, message in broker.published if name == channel and message["type"] == kind
    ]


def test_heartbeat_sensors_and_recovery_are_published(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    broker: MemoryBroker,
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    url = f"/api/v1/sessions/{session_id}/heartbeat"
    assert client.post(url, headers=bearer(student_tokens)).status_code == 200
    first = client.post(url, headers=bearer(student_tokens), json={"sensors": SENSORS})
    assert first.status_code == 200, first.text
    # FPS меняется постоянно: без изменения дискретных полей sensor.status не рассылается.
    client.post(url, headers=bearer(student_tokens), json={"sensors": {**SENSORS, "fps": 3}})
    client.post(
        url, headers=bearer(student_tokens), json={"sensors": {**SENSORS, "camera": "inactive"}}
    )
    published = messages_of(broker, review_channel(session_id), "sensor.status")
    assert [item["payload"]["sensors"]["camera"] for item in published] == ["active", "inactive"]
    assert published[0]["payload"]["sensors"]["fps"] == 7.3
    assert published[0]["payload"]["updated_at"].endswith("Z")

    rows = client.get(
        f"/api/v1/exams/{info['exam_id']}/sessions", headers=bearer(teacher_tokens)
    ).json()
    assert rows[0]["sensors"]["camera"] == "inactive"

    async def go_offline() -> None:
        async with session_factory() as db:
            await db.execute(
                update(ExamSession)
                .where(ExamSession.id == session_id)
                .values(status=SessionStatus.TEMP_OFFLINE)
            )
            await db.commit()

    run(go_offline())
    recovered = client.post(url, headers=bearer(student_tokens), json={"sensors": SENSORS})
    assert recovered.json()["status"] == "IN_PROGRESS"
    statuses = messages_of(broker, review_channel(session_id), "session.status")
    assert statuses and statuses[-1]["payload"]["status"] == "IN_PROGRESS"


def test_messages_flow_and_acknowledgement(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    broker: MemoryBroker,
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    add_staff(client, teacher_tokens, info["exam_id"], "proctor-a", "PROCTOR")
    url = f"/api/v1/sessions/{session_id}/messages"
    assert client.post(url, headers=bearer(student_tokens), json={"body": "hi"}).status_code == 403
    assert client.post(url, headers=bearer(proctor_tokens), json={"body": "   "}).status_code == 422
    sent = client.post(
        url, headers=bearer(proctor_tokens), json={"body": "Пожалуйста, вернитесь в кадр."}
    )
    assert sent.status_code == 201, sent.text
    message_id = sent.json()["id"]
    [pushed] = messages_of(broker, student_channel(session_id), "proctor.message")
    assert pushed["payload"] == {
        "id": message_id,
        "body": "Пожалуйста, вернитесь в кадр.",
        "created_at": pushed["payload"]["created_at"],
    }
    mine = client.get(f"/api/v1/me/sessions/{session_id}/messages", headers=bearer(student_tokens))
    assert [item["id"] for item in mine.json()] == [message_id]
    assert "sender_id" not in mine.json()[0]
    ack_url = f"/api/v1/me/sessions/{session_id}/messages/{message_id}/ack"
    acked = client.post(ack_url, headers=bearer(student_tokens))
    assert acked.status_code == 200 and acked.json()["acknowledged_at"]
    again = client.post(ack_url, headers=bearer(student_tokens))
    assert again.json()["acknowledged_at"] == acked.json()["acknowledged_at"]
    staff = client.get(url, headers=bearer(teacher_tokens)).json()
    assert staff[0]["sender_name"] and staff[0]["acknowledged_at"]
    assert len(messages_of(broker, review_channel(session_id), "proctor.message.acknowledged")) == 1


def test_manual_incident_and_escalation(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    add_staff(client, teacher_tokens, info["exam_id"], "proctor-a", "PROCTOR")
    post_events(client, student_tokens, session_id, event(1))
    created = client.post(
        f"/api/v1/sessions/{session_id}/incidents",
        headers=bearer(proctor_tokens),
        json={"title": "Посторонний в кадре", "severity": "high", "note": "Видно на камере"},
    )
    assert created.status_code == 201, created.text
    incident = created.json()
    assert incident["kind"] == "MANUAL" and incident["status"] == "NEEDS_REVIEW"
    assert incident["created_by"] == "proctor-a"
    assert incident["primary_event_type"] == "PROCTOR_MANUAL"
    assert incident["events"][0]["sequence_number"] < 0
    # Серверное событие не сдвигает клиентскую нумерацию.
    state = client.get(f"/api/v1/sessions/{session_id}/sync-state", headers=bearer(student_tokens))
    assert state.json()["last_confirmed_event_sequence"] == 1
    assert post_events(client, student_tokens, session_id, event(2)).status_code == 200

    escalated = client.post(
        f"/api/v1/incidents/{incident['id']}/escalate",
        headers=bearer(proctor_tokens),
        json={"to": "COMMITTEE", "note": "Нужна оценка комиссии"},
    )
    assert escalated.status_code == 200, escalated.text
    assert escalated.json()["escalated_to"] == "COMMITTEE"
    filtered = client.get(
        "/api/v1/incidents?escalated=true&kind=MANUAL", headers=bearer(teacher_tokens)
    )
    assert [item["id"] for item in filtered.json()] == [incident["id"]]
    assert filtered.headers["X-Total-Count"] == "1"
    by_type = client.get(
        "/api/v1/incidents?event_type=TAB_HIDDEN", headers=bearer(teacher_tokens)
    ).json()
    assert all(item["kind"] == "AUTO" for item in by_type) and by_type
    timeline = client.get(
        f"/api/v1/sessions/{session_id}/events?types=PROCTOR_MANUAL", headers=bearer(teacher_tokens)
    ).json()
    assert [item["event_type"] for item in timeline] == ["PROCTOR_MANUAL"]
    assert timeline[0]["incident_id"] == incident["id"]


def test_terminate_grades_and_notifies(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    session_factory: async_sessionmaker[AsyncSession],
    broker: MemoryBroker,
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    url = f"/api/v1/sessions/{session_id}/terminate"
    reason = {"reason": "Нарушение подтверждено проктором во время экзамена."}
    assert client.post(url, headers=bearer(other_teacher_tokens), json=reason).status_code == 404
    assert client.post(url, headers=bearer(student_tokens), json=reason).status_code == 403
    terminated = client.post(url, headers=bearer(teacher_tokens), json=reason)
    assert terminated.status_code == 200, terminated.text
    body = terminated.json()
    assert body["status"] == "TERMINATED" and body["terminated_by"] == "teacher-a"
    assert body["grading_status"] == "GRADED"
    again = client.post(url, headers=bearer(teacher_tokens), json=reason)
    assert again.status_code == 409
    for channel in (student_channel(session_id), review_channel(session_id)):
        assert messages_of(broker, channel, "session.terminated")[0]["payload"]["reason"]
    assert (
        client.post(
            f"/api/v1/sessions/{session_id}/heartbeat", headers=bearer(student_tokens)
        ).status_code
        == 409
    )

    async def audit() -> dict:
        async with session_factory() as db:
            log = await db.scalar(
                select(AuditLog).where(
                    AuditLog.action == "session.terminated", AuditLog.object_id == session_id
                )
            )
            return log.new_values

    values = run(audit())
    assert values["reason"].startswith("Нарушение") and values["score_possible"] == 1.0
