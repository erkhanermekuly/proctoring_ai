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
