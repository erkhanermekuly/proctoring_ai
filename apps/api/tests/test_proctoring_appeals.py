"""Апелляции (фаза B): запись appeals, очередь комиссии, карточка с evidence, разделение
обязанностей и видимость решения студенту."""

from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers_proctoring import (
    WEBM_HEADER,
    ai_event,
    create_clip,
    post_events,
    review,
    running_session,
    upload_clip,
)


def confirmed_incident(client: TestClient, teacher_tokens, student_tokens, reviewer_tokens):  # noqa: ANN001, ANN201
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    events = post_events(client, student_tokens, session_id, ai_event(1, "PHONE_DETECTED"))
    body = WEBM_HEADER + b"phone clip"
    clip = create_clip(
        client, student_tokens, session_id, key="appeal-clip-01", triggers=["1"], body=body
    )
    assert clip.status_code == 201, clip.text
    assert (
        upload_clip(client, student_tokens, session_id, clip.json()["id"], body).status_code == 204
    )
    assert events.status_code == 200
    client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    [incident] = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()
    assert (
        review(client, reviewer_tokens, incident["id"], "CONFIRMED", "confirm-0001").status_code
        == 200
    )
    return info, incident


def test_appeal_row_queue_detail_and_student_view(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    info, incident = confirmed_incident(client, teacher_tokens, student_tokens, teacher_tokens)
    session_id = info["session_id"]
    appealed = client.post(
        f"/api/v1/incidents/{incident['id']}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Телефон лежал выключенным на столе."},
    )
    assert appealed.status_code == 200, appealed.text
    assert appealed.json()["appeal_status"] == "OPEN"
    twice = client.post(
        f"/api/v1/incidents/{incident['id']}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Повторная попытка апелляции."},
    )
    assert twice.status_code == 409
    assert twice.json()["detail"]["code"] == "APPEAL_EXISTS"
    mine = client.get("/api/v1/me/appeals", headers=bearer(student_tokens)).json()
    assert mine[0]["rationale"] == "Телефон лежал выключенным на столе."
    assert mine[0]["primary_event_type"] == "PHONE_DETECTED"

    committee = login(client, "committee-a@example.edu")
    assert client.get("/api/v1/appeals", headers=bearer(teacher_tokens)).status_code == 403
    queue = client.get("/api/v1/appeals?status=OPEN", headers=bearer(committee))
    assert queue.status_code == 200 and queue.headers["X-Total-Count"] == "1"
    appeal_id = queue.json()[0]["id"]
    detail = client.get(f"/api/v1/appeals/{appeal_id}", headers=bearer(committee)).json()
    assert detail["incident"]["events"][0]["event_type"] == "PHONE_DETECTED"
    assert detail["reviews"][0]["decision"] == "CONFIRMED"
    assert detail["session"]["id"] == session_id
    [clip] = detail["evidence"]
    assert clip["url"].startswith("/api/v1/media/")
    media = client.get(clip["url"])
    assert media.status_code == 200 and media.content.startswith(WEBM_HEADER)

    resolved = client.post(
        f"/api/v1/appeals/{appeal_id}/resolve",
        headers=bearer(committee),
        json={"decision": "OVERTURNED", "rationale": "На записи телефон не используется."},
    )
    assert resolved.status_code == 200, resolved.text
    replay = client.post(
        f"/api/v1/appeals/{appeal_id}/resolve",
        headers=bearer(committee),
        json={"decision": "OVERTURNED", "rationale": "На записи телефон не используется."},
    )
    assert replay.status_code == 200 and replay.json()["decision"] == "OVERTURNED"
    visible = client.get(
        f"/api/v1/me/sessions/{session_id}/incidents", headers=bearer(student_tokens)
    ).json()
    assert visible[0]["status"] == "RESOLVED"
    assert visible[0]["appeal_status"] == "OVERTURNED"
    assert visible[0]["resolution_rationale"] == "На записи телефон не используется."
    closed = client.get("/api/v1/appeals?status=OVERTURNED", headers=bearer(committee)).json()
    assert [item["id"] for item in closed] == [appeal_id]


def test_separation_of_duties(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    admin_tokens: dict[str, str],
) -> None:
    _, incident = confirmed_incident(client, teacher_tokens, student_tokens, admin_tokens)
    client.post(
        f"/api/v1/incidents/{incident['id']}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Телефон лежал выключенным на столе."},
    )
    payload = {"decision": "UPHELD", "rationale": "Администратор сам подтвердил инцидент."}
    blocked = client.post(
        f"/api/v1/incidents/{incident['id']}/resolve", headers=bearer(admin_tokens), json=payload
    )
    assert blocked.status_code == 409
    assert blocked.json()["detail"]["code"] == "SEPARATION_OF_DUTIES"
    committee = login(client, "committee-a@example.edu")
    allowed = client.post(
        f"/api/v1/incidents/{incident['id']}/resolve", headers=bearer(committee), json=payload
    )
    assert allowed.status_code == 200 and allowed.json()["decision"] == "UPHELD"
