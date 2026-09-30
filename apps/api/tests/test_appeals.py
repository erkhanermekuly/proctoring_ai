"""Incident lifecycle: CONFIRMED → APPEALED → RESOLVED с отдельным решением комиссии."""

from fastapi.testclient import TestClient

from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam, event, start_session


def test_student_appeals_confirmed_incident_and_committee_resolves(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment_id = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    session_id = start_session(client, student_tokens, assignment_id)["session_id"]
    client.post(
        f"/api/v1/sessions/{session_id}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
    )
    incident_id = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()[0]["id"]

    # Пока сессия идёт и инцидент не подтверждён, студент его не видит.
    assert (
        client.get(
            f"/api/v1/me/sessions/{session_id}/incidents", headers=bearer(student_tokens)
        ).json()
        == []
    )
    too_early = client.post(
        f"/api/v1/incidents/{incident_id}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Телефон лежал выключенным на столе."},
    )
    assert too_early.status_code == 409

    client.post(f"/api/v1/sessions/{session_id}/submit", headers=bearer(student_tokens))
    confirmed = client.post(
        f"/api/v1/incidents/{incident_id}/review",
        headers=bearer(teacher_tokens),
        json={
            "decision": "CONFIRMED",
            "rationale": "Телефон в руках на протяжении 12 секунд.",
            "idempotency_key": "confirm-0001",
        },
    )
    assert confirmed.status_code == 200
    visible = client.get(
        f"/api/v1/me/sessions/{session_id}/incidents", headers=bearer(student_tokens)
    ).json()
    assert [item["status"] for item in visible] == ["CONFIRMED"]
    assert "confidence" not in visible[0]

    other_student = login(client, "student-a2@example.edu")
    assert (
        client.post(
            f"/api/v1/incidents/{incident_id}/appeal",
            headers=bearer(other_student),
            json={"rationale": "Чужая попытка апелляции."},
        ).status_code
        == 404
    )
    appealed = client.post(
        f"/api/v1/incidents/{incident_id}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Телефон лежал выключенным на столе."},
    )
    assert appealed.status_code == 200
    assert appealed.json()["status"] == "APPEALED"

    # Преподаватель не рассматривает апелляции, комиссия — да.
    assert (
        client.post(
            f"/api/v1/incidents/{incident_id}/resolve",
            headers=bearer(teacher_tokens),
            json={
                "decision": "UPHELD",
                "rationale": "Недостаточно оснований.",
                "idempotency_key": "resolve-0001",
            },
        ).status_code
        == 403
    )
    committee = login(client, "committee-a@example.edu")
    payload = {
        "decision": "OVERTURNED",
        "rationale": "На записи телефон не используется.",
        "idempotency_key": "resolve-0001",
    }
    resolved = client.post(
        f"/api/v1/incidents/{incident_id}/resolve", headers=bearer(committee), json=payload
    )
    assert resolved.status_code == 200, resolved.text
    assert resolved.json()["status"] == "RESOLVED"
    assert resolved.json()["decision"] == "OVERTURNED"
    replay = client.post(
        f"/api/v1/incidents/{incident_id}/resolve", headers=bearer(committee), json=payload
    )
    assert replay.status_code == 200
    assert replay.json()["decision"] == "OVERTURNED"
    history = client.get(
        f"/api/v1/sessions/{session_id}/incidents", headers=bearer(teacher_tokens)
    ).json()[0]
    assert history["status"] == "RESOLVED"
    assert history["events"][0]["event_type"] == "PHONE_DETECTED"
