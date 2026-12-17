from fastapi.testclient import TestClient

from tests.conftest import bearer
from tests.helpers import event
from tests.helpers_proctoring import (
    WEBM_HEADER,
    ai_event,
    create_clip,
    post_events,
    running_session,
    upload_clip,
)


def test_live_overview_lists_accessible_active_sessions(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    posted = client.post(
        f"/api/v1/sessions/{info['session_id']}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
    )
    assert posted.status_code == 200, posted.text

    live = client.get("/api/v1/proctor/live", headers=bearer(teacher_tokens))
    assert live.status_code == 200, live.text
    body = live.json()
    assert body["server_time"].endswith("Z")
    assert body["truncated"] is False
    [exam] = [item for item in body["exams"] if item["exam_id"] == info["exam_id"]]
    assert exam["active_sessions"] == 1
    assert exam["open_incidents"] == 1
    assert exam["max_risk"] > 0
    [session] = [item for item in body["sessions"] if item["session_id"] == info["session_id"]]
    assert session["status"] == "IN_PROGRESS"
    assert session["student_name"] == "Student A"
    assert session["server_deadline"].endswith("Z")

    # Чужой экзамен в сводку не попадает; студенту сводка недоступна.
    foreign = client.get("/api/v1/proctor/live", headers=bearer(other_teacher_tokens))
    assert foreign.status_code == 200
    assert all(item["exam_id"] != info["exam_id"] for item in foreign.json()["exams"])
    assert client.get("/api/v1/proctor/live", headers=bearer(student_tokens)).status_code == 403


def test_incident_review_accepts_patch_as_in_requirements(
    client: TestClient, teacher_tokens: dict[str, str], student_tokens: dict[str, str]
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    client.post(
        f"/api/v1/sessions/{info['session_id']}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
    )
    incidents = client.get(
        f"/api/v1/sessions/{info['session_id']}/incidents", headers=bearer(teacher_tokens)
    )
    incident_id = incidents.json()[0]["id"]
    payload = {
        "decision": "CONFIRMED",
        "rationale": "Телефон виден на записи, решение принято по evidence.",
        "idempotency_key": "review-patch-0001",
    }
    reviewed = client.patch(
        f"/api/v1/incidents/{incident_id}/review", headers=bearer(teacher_tokens), json=payload
    )
    assert reviewed.status_code == 200, reviewed.text
    assert reviewed.json()["status"] == "CONFIRMED"


def test_media_presign_issues_same_origin_url_for_evidence(
    client: TestClient,
    teacher_tokens: dict[str, str],
    student_tokens: dict[str, str],
    other_teacher_tokens: dict[str, str],
) -> None:
    info = running_session(client, teacher_tokens, student_tokens)
    session_id = info["session_id"]
    post_events(client, student_tokens, session_id, ai_event(1, "PHONE_DETECTED"))
    body = WEBM_HEADER + b"presign clip"
    created = create_clip(
        client, student_tokens, session_id, key="presign-clip-0001", triggers=["1"], body=body
    )
    assert created.status_code == 201, created.text
    evidence_id = created.json()["id"]
    uploaded = upload_clip(client, student_tokens, session_id, evidence_id, body)
    assert uploaded.status_code == 204, uploaded.text

    presigned = client.post(
        "/api/v1/media/presign",
        headers=bearer(teacher_tokens),
        json={"kind": "EVIDENCE", "id": evidence_id},
    )
    assert presigned.status_code == 200, presigned.text
    url = presigned.json()["url"]
    assert url.startswith("/api/v1/media/")
    assert client.get(url).status_code == 200

    for tokens, expected in ((other_teacher_tokens, 404), (student_tokens, 403)):
        denied = client.post(
            "/api/v1/media/presign",
            headers=bearer(tokens),
            json={"kind": "EVIDENCE", "id": evidence_id},
        )
        assert denied.status_code == expected, denied.text
    missing = client.post(
        "/api/v1/media/presign",
        headers=bearer(teacher_tokens),
        json={"kind": "EVIDENCE", "id": "no-such-clip"},
    )
    assert missing.status_code == 404
    # Биометрия отделена от результатов (ТЗ §22): без identity.review — 403.
    identity = client.post(
        "/api/v1/media/presign",
        headers=bearer(teacher_tokens),
        json={"kind": "IDENTITY", "id": "any"},
    )
    assert identity.status_code == 403
