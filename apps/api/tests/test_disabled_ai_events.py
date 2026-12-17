"""Disabled AI signals must never create risk, incidents or outbox deadlocks."""

import pytest
from fastapi.testclient import TestClient

from app.event_catalog import AI_EVENT_DETECTORS
from tests.conftest import bearer
from tests.helpers import assign, event, start_session
from tests.helpers_exams import make_bank, make_exam, make_question


def running(client: TestClient, teacher: dict, student: dict, rules: dict) -> str:
    bank = make_bank(client, teacher)
    question = make_question(client, teacher, bank, "TRUE_FALSE")
    exam = make_exam(client, teacher, [question["id"]], proctoring=rules)
    assignment = assign(client, teacher, exam["id"], "student-a")
    return start_session(client, student, assignment)["session_id"]


@pytest.mark.parametrize("rules", [{"disable_ai": True}, {"mode": "MANUAL"}])
def test_disabled_ai_signals_rejected_without_risk_or_incidents(
    client: TestClient, teacher_tokens: dict, student_tokens: dict, rules: dict
) -> None:
    sid = running(client, teacher_tokens, student_tokens, rules)
    events = [
        event(i, kind, source="client_ai", confidence=1, quality_score=1)
        for i, kind in enumerate(AI_EVENT_DETECTORS, 1)
    ]
    response = client.post(
        f"/api/v1/sessions/{sid}/events", headers=bearer(student_tokens), json={"events": events}
    )
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "EVENT_DETECTOR_DISABLED"
    assert response.json()["detail"]["sequence_numbers"] == list(range(1, len(events) + 1))
    technical = client.post(
        f"/api/v1/sessions/{sid}/events",
        headers=bearer(student_tokens),
        json={"events": [event(len(events) + 1, "NETWORK_LOST")]},
    )
    assert technical.status_code == 200
    assert (
        client.get(f"/api/v1/sessions/{sid}/risk", headers=bearer(teacher_tokens)).json()["score"]
        == 0
    )
    incidents = client.get(
        f"/api/v1/sessions/{sid}/incidents", headers=bearer(teacher_tokens)
    ).json()
    assert len(incidents) == 1 and incidents[0]["kind"] == "TECHNICAL"


@pytest.mark.parametrize("kind,detector", AI_EVENT_DETECTORS.items())
def test_individual_detector_cannot_be_bypassed_by_spoofing_source(
    client: TestClient, teacher_tokens: dict, student_tokens: dict, kind: str, detector: str
) -> None:
    sid = running(client, teacher_tokens, student_tokens, {"detectors": {detector: False}})
    response = client.post(
        f"/api/v1/sessions/{sid}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, kind, source="browser")]},
    )
    assert response.status_code == 422
    assert response.json()["detail"]["sequence_numbers"] == [1]


def test_outbox_can_retry_allowed_events_and_keep_idempotency(
    client: TestClient, teacher_tokens: dict, student_tokens: dict
) -> None:
    sid = running(client, teacher_tokens, student_tokens, {"disable_ai": True})
    path = f"/api/v1/sessions/{sid}/events"
    allowed = [event(2, "NETWORK_LOST"), event(3, "TAB_HIDDEN")]
    mixed = client.post(
        path,
        headers=bearer(student_tokens),
        json={
            "events": [
                event(1, "PHONE_DETECTED", source="client_ai"),
                *allowed,
            ]
        },
    )
    assert mixed.status_code == 422 and mixed.json()["detail"]["sequence_numbers"] == [1]
    accepted = client.post(path, headers=bearer(student_tokens), json={"events": allowed})
    assert accepted.status_code == 200
    assert accepted.json()["accepted"] == 2 and accepted.json()["last_confirmed_sequence"] == 3
    repeated = client.post(path, headers=bearer(student_tokens), json={"events": allowed})
    assert repeated.json()["accepted"] == 0
    assert repeated.json()["event_ids"] == accepted.json()["event_ids"]


@pytest.mark.parametrize(
    "rules", [{"disable_ai": True}, {"mode": "MANUAL"}, {"detectors": {"face": False}}]
)
def test_disabled_identity_probe_does_not_read_or_analyse_an_image(
    client: TestClient, teacher_tokens: dict, student_tokens: dict, rules: dict
) -> None:
    sid = running(client, teacher_tokens, student_tokens, rules)
    response = client.post(
        f"/api/v1/sessions/{sid}/identity-probe",
        headers={**bearer(student_tokens), "Content-Type": "image/jpeg"},
        content=b"invalid image",
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "IDENTITY_PROBE_DISABLED"
