"""HYB-10: an appeal in a profile without video. The student learns why the episode was confirmed;
a missing recording and the state of the identity are not arguments against the student."""

import json

import pytest

from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, event, start_session
from tests.helpers_local import API, begin, local_event

REASON = "Телефон в кадре 12 секунд, студент смотрит на экран телефона."


def confirm(client, tokens, incident_id, status=200):
    reply = client.post(
        f"{API}/incidents/{incident_id}/review",
        headers=bearer(tokens),
        json=dict(decision="CONFIRMED", rationale=REASON, idempotency_key="confirm-0001"),
    )
    assert reply.status_code == status, reply.text


def finished(client, teacher, student, proctor, *kinds):
    _, sid = begin(client, teacher, student, proctor)
    for seq, kind in enumerate(kinds, start=1):
        sent = client.post(
            f"{API}/sessions/{sid}/events", headers=bearer(student), json=local_event(seq, kind)
        )
        assert sent.status_code == 200, sent.text
    assert client.post(f"{API}/sessions/{sid}/submit", headers=bearer(student)).status_code == 200
    incidents = client.get(f"{API}/sessions/{sid}/incidents", headers=bearer(teacher)).json()
    return sid, {item["primary_event_type"]: item for item in incidents}


def mine(client, student, sid):
    return client.get(f"{API}/me/sessions/{sid}/incidents", headers=bearer(student)).json()


def test_the_student_sees_the_basis_and_the_committee_sees_that_no_video_was_due(
    client, local_pilot, teacher_tokens, student_tokens, proctor_tokens, admin_tokens
):
    sid, incidents = finished(
        client, teacher_tokens, student_tokens, proctor_tokens, "PHONE_DETECTED"
    )
    grading = f"{API}/sessions/{sid}/grading"
    score = client.get(grading, headers=bearer(teacher_tokens)).json()["session"]
    # The episode waits for a decision; the student sees the score at once all the same.
    waiting = client.get(f"{API}/sessions/{sid}", headers=bearer(student_tokens)).json()
    assert waiting["awaiting_proctor_review"] is True
    assert waiting["score_earned"] == score["score_earned"] is not None
    assert mine(client, student_tokens, sid) == []
    incident_id = incidents["PHONE_DETECTED"]["id"]
    confirm(client, teacher_tokens, incident_id)
    (shown,) = mine(client, student_tokens, sid)
    assert shown["decision_rationale"] == REASON and shown["decided_at"]
    assert shown["processing_profile"] == "LOCAL_ONLY" and shown["appeal_until"]
    # The basis without the person who decided and without figures of a model.
    text = json.dumps(shown)
    for secret in ("teacher", "reviewer", "confidence", "risk", "model"):
        assert secret not in text.lower(), secret

    appealed = client.post(
        f"{API}/incidents/{incident_id}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Это калькулятор, разрешённый правилами экзамена."},
    )
    assert appealed.status_code == 200, appealed.text
    assert appealed.json()["decision_rationale"] == REASON
    appeal_id = appealed.json()["appeal_id"]
    detail = client.get(f"{API}/appeals/{appeal_id}", headers=bearer(admin_tokens)).json()
    assert detail["evidence"] == [] and detail["processing_profile"] == "LOCAL_ONLY"
    assert detail["identity_source"] == "LOCAL_DEVICE_VERIFIED"
    assert [row["rationale"] for row in detail["reviews"]] == [REASON]
    resolved = client.post(
        f"{API}/appeals/{appeal_id}/resolve",
        headers=bearer(admin_tokens),
        json=dict(decision="OVERTURNED", rationale="Правила разрешают калькулятор."),
    )
    assert resolved.status_code == 200, resolved.text
    # The academic result is the same before and after the whole story.
    after = client.get(grading, headers=bearer(teacher_tokens)).json()["session"]
    seen = client.get(f"{API}/sessions/{sid}", headers=bearer(student_tokens)).json()
    assert score["score_possible"] is not None
    for key in ("status", "score_earned", "score_possible", "grading_status"):
        assert after[key] == score[key] == seen[key], key


@pytest.mark.parametrize("kind", ["CAMERA_LOST", "MIC_LOST", "NETWORK_LOST"])
def test_a_technical_failure_cannot_be_confirmed_as_a_violation(
    client, local_pilot, teacher_tokens, student_tokens, proctor_tokens, kind
):
    sid, incidents = finished(client, teacher_tokens, student_tokens, proctor_tokens, kind)
    for item in incidents.values():
        assert item["kind"] == "TECHNICAL"
        confirm(client, teacher_tokens, item["id"], status=409)
    assert mine(client, student_tokens, sid) == []


def test_reasons_written_for_the_committee_before_are_not_opened_to_students(
    client, teacher_tokens, student_tokens
):
    """SERVER_ASSISTED: reviewers were never told that the student would read the comment."""
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    sid = start_session(client, student_tokens, assignment)["session_id"]
    client.post(
        f"{API}/sessions/{sid}/events",
        headers=bearer(student_tokens),
        json={"events": [event(1, "PHONE_DETECTED", source="client_ai", confidence=0.9)]},
    )
    client.post(f"{API}/sessions/{sid}/submit", headers=bearer(student_tokens))
    (incident,) = client.get(
        f"{API}/sessions/{sid}/incidents", headers=bearer(teacher_tokens)
    ).json()
    confirm(client, teacher_tokens, incident["id"])
    (shown,) = mine(client, student_tokens, sid)
    assert shown["processing_profile"] == "SERVER_ASSISTED"
    assert shown["decision_rationale"] is None and REASON not in json.dumps(shown)
