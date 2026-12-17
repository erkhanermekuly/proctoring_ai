"""Живой просмотр (WebRTC): сервер пересылает сигналы между проверяющим и студентом."""

from fastapi.testclient import TestClient

from app.broker import MemoryBroker, review_channel, student_channel
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, start_session
from tests.helpers_accounts import audit_actions
from tests.helpers_proctoring import add_staff, running_session

VIEWER = "viewer-0123456789"


def signals(broker: MemoryBroker, channel: str) -> list[dict]:
    return [
        message["payload"]
        for published, message in broker.published
        if published == channel and message["type"] == "live.signal"
    ]


def test_signals_are_relayed_between_proctor_and_student(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
    admin_tokens: dict[str, str],
    broker: MemoryBroker,
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    assert info["status"] == "IN_PROGRESS"
    add_staff(client, teacher_tokens, info["exam_id"], "proctor-a", "PROCTOR")

    config = client.get("/api/v1/live/config", headers=bearer(student_tokens))
    assert config.json() == {"enabled": True, "ice_servers": []}

    started = client.post(
        f"/api/v1/sessions/{session_id}/live/signal",
        headers=bearer(proctor_tokens),
        json={"viewer_id": VIEWER, "kind": "request"},
    )
    assert started.status_code == 200, started.text
    [request] = signals(broker, student_channel(session_id))
    assert request["kind"] == "request" and request["viewer_id"] == VIEWER
    assert request["viewer_name"]

    offer = client.post(
        f"/api/v1/me/sessions/{session_id}/live/signal",
        headers=bearer(student_tokens),
        json={"viewer_id": VIEWER, "kind": "offer", "data": {"type": "offer", "sdp": "v=0"}},
    )
    assert offer.status_code == 204, offer.text
    [relayed] = signals(broker, review_channel(session_id))
    assert relayed == {
        "viewer_id": VIEWER,
        "kind": "offer",
        "data": {"type": "offer", "sdp": "v=0"},
    }

    # Студент не может слать сигналы проверяющего; большой сигнал отклоняется.
    wrong_kind = client.post(
        f"/api/v1/me/sessions/{session_id}/live/signal",
        headers=bearer(student_tokens),
        json={"viewer_id": VIEWER, "kind": "request"},
    )
    assert wrong_kind.status_code == 422
    too_large = client.post(
        f"/api/v1/sessions/{session_id}/live/signal",
        headers=bearer(proctor_tokens),
        json={"viewer_id": VIEWER, "kind": "answer", "data": {"sdp": "x" * 40_000}},
    )
    assert too_large.status_code == 413
    assert "proctor.live_view_started" in audit_actions(client, admin_tokens, action="proctor.")


def test_live_view_needs_control_permission_scope_and_a_running_attempt(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    proctor_tokens: dict[str, str],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    committee = login(client, "committee-a@example.edu")
    body = {"viewer_id": VIEWER, "kind": "request"}
    url = f"/api/v1/sessions/{session_id}/live/signal"
    # Комиссия и проктор — одна роль надзора: видят все экзамены организации и могут
    # запросить живой просмотр без назначения в сотрудники.
    assert client.post(url, headers=bearer(committee), json=body).status_code == 200
    assert client.post(url, headers=bearer(proctor_tokens), json=body).status_code == 200
    # Преподаватель-коллега, не добавленный в сотрудники, попытку не видит.
    other_teacher = login(client, "teacher-a2@example.edu")
    assert client.post(url, headers=bearer(other_teacher), json=body).status_code == 404
    other = login(client, "student-a2@example.edu")
    foreign = client.post(
        f"/api/v1/me/sessions/{session_id}/live/signal",
        headers=bearer(other),
        json={"viewer_id": VIEWER, "kind": "offer"},
    )
    assert foreign.status_code == 404

    exam = create_published_exam(client, teacher_tokens, requires_identity_check=True)
    waiting = start_session(
        client, student_tokens, assign(client, teacher_tokens, exam["exam_id"], "student-a")
    )
    assert waiting["status"] == "IDENTITY_CHECK"
    not_running = client.post(
        f"/api/v1/sessions/{waiting['session_id']}/live/signal",
        headers=bearer(teacher_tokens),
        json=body,
    )
    assert not_running.status_code == 409
    assert not_running.json()["detail"]["code"] == "SESSION_NOT_ACTIVE"
