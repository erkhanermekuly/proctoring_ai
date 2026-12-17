import asyncio

from fastapi.testclient import TestClient

from app.broker import MemoryBroker, publish_session_event
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, start_session


def test_websocket_channels_are_split_by_audience(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
    broker: MemoryBroker,
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]

    with client.websocket_connect(f"/api/v1/ws/sessions/{session_id}") as student_ws:
        student_ws.send_json({"type": "auth", "access_token": student_tokens["access_token"]})
        auth_ok = student_ws.receive_json()
        assert {key: auth_ok[key] for key in ("type", "session_id", "audience")} == {
            "type": "auth.ok",
            "session_id": session_id,
            "audience": "student",
        }
        assert auth_ok["server_time"].endswith("Z")
        # ТЗ §18 exam.time_sync: серверное время и дедлайн попытки сразу после подключения.
        time_sync = student_ws.receive_json()
        assert time_sync["type"] == "exam.time_sync"
        assert time_sync["payload"]["status"] == "IN_PROGRESS"
        assert time_sync["payload"]["server_deadline"].endswith("Z")
        assert time_sync["payload"]["server_time"].endswith("Z")
        with client.websocket_connect(f"/api/v1/ws/sessions/{session_id}") as review_ws:
            review_ws.send_json({"type": "auth", "access_token": teacher_tokens["access_token"]})
            assert review_ws.receive_json()["audience"] == "review"
            asyncio.run(
                publish_session_event(session_id, "risk.updated", {"score": 0.5}, audience="review")
            )
            asyncio.run(
                publish_session_event(
                    session_id, "session.status", {"status": "IN_PROGRESS"}, audience="student"
                )
            )
            assert review_ws.receive_json()["type"] == "risk.updated"
            assert student_ws.receive_json()["type"] == "session.status"

    with client.websocket_connect(f"/api/v1/ws/sessions/{session_id}") as foreign_ws:
        foreign_ws.send_json({"type": "auth", "access_token": other_teacher_tokens["access_token"]})
        closed = foreign_ws.receive()
        assert closed["type"] == "websocket.close"
        assert closed["code"] == 4401

    with client.websocket_connect(f"/api/v1/ws/sessions/{session_id}") as bad_ws:
        bad_ws.send_json({"type": "auth", "access_token": "garbage"})
        closed = bad_ws.receive()
        assert closed["code"] == 4401

    other_student = login(client, "student-a2@example.edu")
    with client.websocket_connect(f"/api/v1/ws/sessions/{session_id}") as stranger_ws:
        stranger_ws.send_json({"type": "auth", "access_token": other_student["access_token"]})
        assert stranger_ws.receive()["code"] == 4401
    assert "proctoring_refresh" in client.cookies or bearer(student_tokens)


def test_watch_heartbeat_tells_the_student_who_is_watching(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    broker: MemoryBroker,
) -> None:
    """Проверяющий открыл попытку: студент получает `proctor.watching` с именем, при закрытии —
    `active: false`; студенту самому эндпоинт недоступен."""
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    body = {"viewer_id": "tab-12345678", "active": True}
    with client.websocket_connect(f"/api/v1/ws/sessions/{session_id}") as student_ws:
        student_ws.send_json({"type": "auth", "access_token": student_tokens["access_token"]})
        assert student_ws.receive_json()["type"] == "auth.ok"
        assert student_ws.receive_json()["type"] == "exam.time_sync"
        watched = client.post(
            f"/api/v1/sessions/{session_id}/watch", headers=bearer(proctor_tokens), json=body
        )
        assert watched.status_code == 204, watched.text
        message = student_ws.receive_json()
        assert message["type"] == "proctor.watching"
        assert message["payload"] == {
            "viewer_id": "tab-12345678",
            "viewer_name": "Proctor A",
            "active": True,
        }
        left = client.post(
            f"/api/v1/sessions/{session_id}/watch",
            headers=bearer(proctor_tokens),
            json={**body, "active": False},
        )
        assert left.status_code == 204
        assert student_ws.receive_json()["payload"]["active"] is False
    forbidden = client.post(
        f"/api/v1/sessions/{session_id}/watch", headers=bearer(student_tokens), json=body
    )
    assert forbidden.status_code == 403


async def test_expiry_while_waiting_never_forwards_pending_event() -> None:
    from datetime import timedelta
    from unittest.mock import AsyncMock, patch

    from app import realtime
    from app.timeutils import utc_now

    start = utc_now()
    socket, broker = AsyncMock(), AsyncMock()
    grant = realtime.Grant("review", "review", start.timestamp() + 1)
    broker.get.return_value = {"type": "risk.updated"}
    with patch.object(
        realtime, "utc_now", side_effect=[start, start] + [start + timedelta(seconds=2)] * 4
    ):
        await realtime.pump(socket, broker, grant, "test", "session")
    broker.get.assert_awaited_once_with(timeout=1)
    socket.send_json.assert_not_called()
    socket.close.assert_awaited_once()


async def test_changed_channel_during_wait_closes_old_subscription() -> None:
    from datetime import timedelta
    from unittest.mock import AsyncMock, patch

    from app import realtime
    from app.timeutils import utc_now

    now = utc_now()
    later = now + timedelta(seconds=61)
    socket, broker = AsyncMock(), AsyncMock()
    grant = realtime.Grant("review", "review", now.timestamp() + 120)
    other = realtime.Grant("student", "student", grant.token_expires_at)
    broker.get.return_value = {"type": "risk.updated"}
    with (
        patch.object(realtime, "utc_now", side_effect=[now, now, later]),
        patch.object(realtime, "authorize", return_value=other),
    ):
        await realtime.pump(socket, broker, grant, "test", "session")
    socket.send_json.assert_not_called()
    socket.close.assert_awaited_once()
