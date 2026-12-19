"""Acceptance tests T01–T03: in LOCAL_ONLY no student media reaches the server.

T01 runs a synthetic session from device registration to logout and inspects every request
the client sends, the object storage, the media tables and the logs. T02 repeats the checks
through a dropped connection, a new login, a change of the organization profile, a restored
tab and the queue of an old client. T03 covers the old media routes, an incompatible
configuration, a failed model and the pause of the pilot after a critical failure.

The same attempt in a real browser, with WebSocket frames, WebRTC and browser storage, is
tests/browser_local_only.py; the gateway log of the stand is read by
infra/scripts/check-local-traffic.py (docs/operations/local-only-network.md).
"""

import base64
import json
import logging
import re

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.event_catalog import LOCAL_MODEL_VERSIONS, is_technical_event
from app.middleware import MEDIA_ROUTES
from app.models import ExamSession, ProctoringEvent
from app.processing_policy import ensure_deployment_compatible, freeze_attempt_policy
from app.risk_engine import calculate_risk
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam
from tests.helpers_exams import save
from tests.helpers_local import (
    API,
    BODY_LIMIT,
    NOTHING,
    Capture,
    begin,
    local_event,
    sign_in_again,
    stored_media,
    violations,
)
from tests.helpers_proctoring import JPEG, run
from tests.helpers_study import KSET
from tests.test_local_only_isolation import media_requests, opened
from tests.test_processing_policy import choose_profile, error_code
from tests.test_risk_engine import event as risk_event


def test_the_capture_recognizes_media_in_every_form():
    jpeg = b"\xff\xd8\xff\xe0" + b"\x00" * 300
    samples = [
        ("PUT", "/a", "image/jpeg", jpeg),
        ("POST", "/b", "multipart/form-data; boundary=x", b"--x\r\n\r\n--x--"),
        ("POST", "/c", "application/octet-stream", b"\x1a\x45\xdf\xa3clip"),
        ("POST", "/d", "application/json", jpeg),
        ("POST", "/e", "application/json", json.dumps({"frame": "x"}).encode()),
        ("POST", "/f", "application/json", json.dumps({"v": "data:image/png;base64,AA"}).encode()),
        (
            "POST",
            "/g",
            "application/json",
            json.dumps({"payload": {"note": base64.b64encode(jpeg).decode()}}).encode(),
        ),
        ("POST", "/h", "application/json", json.dumps({"vector": [0.1] * 128}).encode()),
        ("POST", "/i", "application/json", json.dumps({"type": "offer", "sdp": "v=0"}).encode()),
        ("POST", "/j", "application/json", b"x" * (BODY_LIMIT + 1)),
    ]
    for sample in samples:
        assert violations([sample]), sample[1]
    # A device key, a signature, an answer and an event are not media.
    clean = [
        ("POST", "/k", "application/json", json.dumps({"public_key": "A" * 124}).encode()),
        ("POST", "/l", "application/json", json.dumps({"signature": "B" * 86}).encode()),
        ("PATCH", "/m", "application/json", json.dumps({"value": "essay " * 500}).encode()),
        ("POST", "/n", "application/json", json.dumps({"event_type": "PHONE_DETECTED"}).encode()),
        ("POST", "/o", "", b""),
    ]
    assert violations(clean) == []


def test_t01_a_synthetic_session_sends_no_media_from_registration_to_logout(
    client,
    study,
    local_pilot,
    storage,
    caplog,
    teacher_tokens,
    student_tokens,
    proctor_tokens,
    session_factory,
):
    caplog.set_level(logging.INFO)  # the level of a production origin
    capture = Capture(client, study.http)
    student = bearer(student_tokens)
    # Registration, the face check on the device, the test.
    exam, sid = begin(client, teacher_tokens, student_tokens, proctor_tokens)
    save(client, student_tokens, sid, exam["question_id"], exam["correct_option_id"], "t01-answer")
    # A phone seen by the local detector: a closed event, no frame and no clip.
    events = client.post(
        f"{API}/sessions/{sid}/events", headers=student, json=local_event(1, "PHONE_DETECTED")
    )
    assert events.status_code == 200, events.text
    # The schema is closed: a field that could carry a sample is refused, not ignored.
    for field in ("frame", "image", "transcript", "payload", "confidence"):
        extra = {**local_event(2, "PHONE_DETECTED"), field: "x"}
        refused = capture.as_old_client(
            lambda body=extra: client.post(
                f"{API}/sessions/{sid}/events", headers=student, json=body
            )
        )
        assert refused.status_code == 422, field
    submitted = client.post(f"{API}/sessions/{sid}/submit", headers=student)
    assert submitted.status_code == 200, submitted.text
    # The spoken answer of the study: the confirmed text only, recognized on the device.
    active = study.open_pilot("C", voice_trial=True)
    study.send(student_tokens, "join", active, consent=True, voice_consent=True, session_id=sid)
    assert study.pass_test(student_tokens) == KSET
    spoken = "Потому что LEFT"
    study.answer(
        student_tokens, spoken, branch=study.propose(spoken), answer_method="VOICE_CONFIRMED"
    )
    logout = client.post(
        f"{API}/auth/logout", headers={"X-Requested-With": "XMLHttpRequest", **student}
    )
    assert logout.status_code == 204

    assert violations(capture.requests) == []
    # The whole exchange is this closed list of JSON requests.
    assert capture.routes() == [
        ("GET", "/studies"),
        ("PATCH", "/api/v1/sessions/{id}/answers"),
        ("POST", "/api/v1/account/device-enrollments"),
        ("POST", "/api/v1/admin/users/student-a/device-enrollments/confirm"),
        ("POST", "/api/v1/auth/logout"),
        ("POST", "/api/v1/exams"),
        ("POST", "/api/v1/exams/{id}/assignments"),
        ("POST", "/api/v1/exams/{id}/publish"),
        ("POST", "/api/v1/question-banks"),
        ("POST", "/api/v1/questions"),
        ("POST", "/api/v1/sessions"),
        ("POST", "/api/v1/sessions/{id}/consent"),
        ("POST", "/api/v1/sessions/{id}/events"),
        ("POST", "/api/v1/sessions/{id}/identity-local"),
        ("POST", "/api/v1/sessions/{id}/identity-local/challenge"),
        ("POST", "/api/v1/sessions/{id}/start"),
        ("POST", "/api/v1/sessions/{id}/submit"),
        ("POST", "/api/v1/sessions/{id}/system-check"),
        ("POST", "/studies/commands"),
    ]
    assert stored_media(session_factory, storage) == NOTHING

    async def journal():
        async with session_factory() as db:
            rows = await db.scalars(
                select(ProctoringEvent).where(ProctoringEvent.session_id == sid)
            )
            return [(row.event_type, row.source, sorted(row.payload_json)) for row in rows]

    # The journal holds the event with the fields of the closed schema and nothing else.
    assert run(journal()) == [
        ("PHONE_DETECTED", "client_ai", sorted(local_event(1, "PHONE_DETECTED")))
    ]
    # Logs carry routes and statuses, never a body, a frame or the spoken text.
    assert "POST /api/v1/sessions/{session_id}/events 200" in caplog.text
    assert sid not in caplog.text
    for sample in ("data:image", "/9j/", "base64", spoken, "LEFT JOIN"):
        assert sample not in caplog.text, sample


def test_t02_interruptions_open_no_upload_no_connection_and_no_media_object(
    client,
    local_pilot,
    storage,
    caplog,
    admin_tokens,
    teacher_tokens,
    student_tokens,
    proctor_tokens,
    session_factory,
):
    caplog.set_level(logging.INFO)  # the level of a production origin
    capture = Capture(client)
    student = bearer(student_tokens)
    exam, sid = begin(client, teacher_tokens, student_tokens, proctor_tokens)
    events_url = f"{API}/sessions/{sid}/events"

    def old_queue(tokens):
        """What an outdated tab still holds: snapshots, clips, signalling, answer files."""
        return capture.as_old_client(lambda: opened(client, tokens, sid))

    def checkpoint(name, tokens=student_tokens):
        assert old_queue(tokens) == [], name
        assert stored_media(session_factory, storage) == NOTHING, name
        detail = client.get(f"{API}/sessions/{sid}", headers=bearer(tokens)).json()
        assert detail["processing_profile"] == "LOCAL_ONLY", name

    checkpoint("start")
    # The network dropped: the same event is sent again and is neither doubled nor changed.
    first = client.post(events_url, headers=student, json=local_event(1, "NETWORK_LOST"))
    again = client.post(events_url, headers=student, json=local_event(1, "NETWORK_LOST"))
    assert first.status_code == again.status_code == 200
    assert again.json()["accepted"] == 0 and again.json()["event_ids"] == first.json()["event_ids"]
    checkpoint("network drop")
    # A new login in the middle of the attempt.
    fresh = sign_in_again(client, local_pilot)
    checkpoint("new login", fresh)
    # The organization returns to SERVER_ASSISTED: the attempt keeps the frozen profile.
    assert choose_profile(client, admin_tokens, "SERVER_ASSISTED").status_code == 200
    checkpoint("profile change")
    for staff in (teacher_tokens, proctor_tokens, admin_tokens):
        assert old_queue(staff) == []
    # The tab is restored: the state names the same policy, events continue in order.
    state = client.get(f"{API}/sessions/{sid}/sync-state", headers=student).json()
    assert state["policy_version"] == "local-1" and state["last_confirmed_event_sequence"] == 1
    assert (
        client.post(events_url, headers=student, json=local_event(2, "TAB_HIDDEN")).status_code
        == 200
    )
    # An event in the format of the old client is not accepted into a local attempt.
    legacy = dict(
        events=[
            dict(
                sequence_number=3,
                event_type="PHONE_DETECTED",
                source="client_ai",
                started_at="2027-02-01T09:00:00Z",
                payload={"frame": "synthetic"},
            )
        ]
    )
    refused = capture.as_old_client(lambda: client.post(events_url, headers=student, json=legacy))
    assert refused.status_code in (409, 422)
    checkpoint("restored tab")
    save(client, student_tokens, sid, exam["question_id"], exam["correct_option_id"], "t02-answer")
    assert client.post(f"{API}/sessions/{sid}/submit", headers=student).status_code == 200
    # After the end: still nothing, for the student and for the staff.
    checkpoint("finished")
    for staff in (teacher_tokens, proctor_tokens, admin_tokens):
        assert old_queue(staff) == []

    # The attempt's own traffic carried no media; the old client's requests did, and each of
    # them was refused before anything was stored.
    assert violations(capture.requests) == []
    assert violations(capture.old_client)
    assert stored_media(session_factory, storage) == NOTHING
    assert storage.removed == []

    async def journal():
        async with session_factory() as db:
            rows = await db.scalars(
                select(ProctoringEvent)
                .where(ProctoringEvent.session_id == sid)
                .order_by(ProctoringEvent.sequence_number)
            )
            return [row.event_type for row in rows]

    assert run(journal()) == ["NETWORK_LOST", "TAB_HIDDEN"]
    assert "PUT /api/v1/sessions/{session_id}/identity-check 403" in caplog.text
    for sample in ("synthetic", "data:image", "/9j/", "v=0", JPEG[:8].hex()):
        assert sample not in caplog.text, sample


def test_t03_old_media_routes_are_refused_with_synthetic_data(
    client,
    local_pilot,
    storage,
    monkeypatch,
    teacher_tokens,
    student_tokens,
    proctor_tokens,
    session_factory,
):
    _, sid = begin(client, teacher_tokens, student_tokens, proctor_tokens)
    # The attempt is frozen as LOCAL_ONLY: what an old client would send is refused.
    statuses = {}
    for method, path, extra in media_requests(sid):
        response = client.request(
            method,
            API + path,
            headers={**bearer(student_tokens), **extra.get("headers", {})},
            content=extra.get("content"),
            json=extra.get("json"),
        )
        statuses[(method, path.replace(sid, "{id}"))] = response.status_code
    assert len(statuses) == 9
    assert all(400 <= status < 500 for status in statuses.values()), statuses
    assert stored_media(session_factory, storage) == NOTHING
    # The pilot origin: every media route of the API answers MEDIA_DISABLED before the body
    # is read, with a token or without one.
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")
    fill = {"session_id": sid, "number": "1"}
    for method, template in MEDIA_ROUTES:
        path = re.sub(r"{(\w+)}", lambda found: fill.get(found[1], "any"), template)
        for headers in (bearer(student_tokens), {}):
            refused = client.request(
                method,
                API + path,
                headers={**headers, "Content-Type": "image/jpeg"},
                content=JPEG,
            )
            assert refused.status_code == 403, (method, template)
            assert error_code(refused) == "MEDIA_DISABLED", (method, template)
    assert len(MEDIA_ROUTES) == 14
    assert stored_media(session_factory, storage) == NOTHING


def test_t03_the_policy_refuses_an_incompatible_configuration(
    client, admin_tokens, monkeypatch, session_factory
):
    settings = get_settings()
    # The origin: LOCAL_ONLY does not start with recording or Live View switched on.
    for name in ("session_recording_enabled", "live_view_enabled"):
        with monkeypatch.context() as patch:
            patch.setattr(settings, "processing_profile", "LOCAL_ONLY")
            patch.setattr(settings, "session_recording_enabled", name.startswith("session"))
            patch.setattr(settings, "live_view_enabled", name.startswith("live"))
            with pytest.raises(RuntimeError, match=name.upper()):
                ensure_deployment_compatible(settings)
    # The organization: the same conflict is refused in the settings.
    monkeypatch.setattr(settings, "session_recording_enabled", True)
    refused = choose_profile(client, admin_tokens, "LOCAL_ONLY")
    assert refused.status_code == 409 and error_code(refused) == "POLICY_CONFLICT"
    # The attempt: an unknown profile and a recorded review never start as local.
    monkeypatch.setattr(settings, "session_recording_enabled", False)
    monkeypatch.setattr(settings, "live_view_enabled", False)
    with pytest.raises(Exception) as unknown:
        freeze_attempt_policy("HYBRID", {})
    assert unknown.value.detail["code"] == "POLICY_UNKNOWN"
    with pytest.raises(Exception) as recorded:
        freeze_attempt_policy("LOCAL_ONLY", {"mode": "RECORDED_REVIEW"})
    assert recorded.value.detail["code"] == "POLICY_CONFLICT"
    assert recorded.value.detail["conflicts"] == ["PROCTORING_MODE"]
    snapshot = {"mode": "HYBRID", "full_recording": True}
    assert freeze_attempt_policy("LOCAL_ONLY", snapshot) == "local-1"
    assert snapshot["full_recording"] is False


def test_t03_a_failed_model_or_device_is_not_a_violation(
    client, local_pilot, teacher_tokens, student_tokens, proctor_tokens, session_factory
):
    _, sid = begin(client, teacher_tokens, student_tokens, proctor_tokens)
    technical = ("CAMERA_LOST", "MIC_LOST", "NETWORK_LOST")
    for seq, kind in enumerate(technical, start=1):
        assert is_technical_event(kind)
        sent = client.post(
            f"{API}/sessions/{sid}/events",
            headers=bearer(student_tokens),
            json=local_event(seq, kind),
        )
        assert sent.status_code == 200, sent.text
    # A failure adds nothing to the academic risk; it is listed apart as technical.
    risk = calculate_risk([risk_event(kind) for kind in technical])
    assert risk.score == 0 and risk.academic_raw == 0
    assert sorted(risk.technical_events) == sorted(technical)
    # The closed schema has no event for "the model failed": a failure cannot be reported
    # as a detection, and an event of a detector is refused with another model's version.
    assert not any("MODEL" in name or "FAIL" in name for name in LOCAL_MODEL_VERSIONS)
    forged = {**local_event(4, "PHONE_DETECTED"), "model_version": "browser-1"}
    assert (
        client.post(
            f"{API}/sessions/{sid}/events", headers=bearer(student_tokens), json=forged
        ).status_code
        == 422
    )


def set_pause(client, admin_tokens, paused, profile="LOCAL_ONLY"):
    admin = bearer(admin_tokens)
    current = client.get(f"{API}/organization-settings", headers=admin).json()
    current["values"]["processing"] = {"profile": profile, "paused": paused}
    return client.put(
        f"{API}/organization-settings",
        headers=admin,
        json={"revision": current["revision"], "values": current["values"]},
    )


def test_t03_a_critical_failure_pauses_the_pilot_and_moves_nobody_to_recording(
    client,
    study,
    local_pilot,
    storage,
    monkeypatch,
    admin_tokens,
    teacher_tokens,
    student_tokens,
    proctor_tokens,
    session_factory,
):
    another = local_pilot.another
    exam, sid = begin(client, teacher_tokens, student_tokens, proctor_tokens)
    active = study.open_pilot("C")
    waiting = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, waiting["exam_id"], "student-a2")

    def start_new():
        return client.post(
            f"{API}/sessions", headers=bearer(another), json={"assignment_id": assignment}
        )

    assert set_pause(client, admin_tokens, True).status_code == 200
    shown = client.get(f"{API}/organization-settings", headers=bearer(admin_tokens)).json()
    assert shown["values"]["processing"] == {"profile": "LOCAL_ONLY", "paused": True}
    # No new attempt starts, and none is started in another profile instead.
    refused = start_new()
    assert refused.status_code == 409 and error_code(refused) == "PILOT_PAUSED"
    # While the pause lasts the profile cannot be relaxed, in one request or in two.
    for paused in (True, False):
        switched = set_pause(client, admin_tokens, paused, "SERVER_ASSISTED")
        assert switched.status_code == 409, switched.text
    assert error_code(set_pause(client, admin_tokens, False, "SERVER_ASSISTED")) == "PILOT_PAUSED"

    async def profiles():
        async with session_factory() as db:
            rows = await db.scalars(select(ExamSession.processing_profile))
            return sorted(rows)

    assert run(profiles()) == ["LOCAL_ONLY"]
    # The study recruits nobody either.
    offer = study.get(another)["protocols"][0]
    assert offer["paused"] is True
    joined = study.send(another, "join", active, 409, consent=True, session_id=sid)
    assert joined["detail"]["code"] == "PILOT_PAUSED"
    # The running attempt goes on: the answer is saved, the journal accepts events, the work
    # is submitted, and media stays closed.
    save(
        client, student_tokens, sid, exam["question_id"], exam["correct_option_id"], "paused-answer"
    )
    sent = client.post(
        f"{API}/sessions/{sid}/events",
        headers=bearer(student_tokens),
        json=local_event(1, "TAB_HIDDEN"),
    )
    assert sent.status_code == 200
    assert opened(client, student_tokens, sid) == []
    assert (
        client.post(f"{API}/sessions/{sid}/submit", headers=bearer(student_tokens)).status_code
        == 200
    )
    detail = client.get(f"{API}/sessions/{sid}", headers=bearer(student_tokens)).json()
    assert detail["processing_profile"] == "LOCAL_ONLY" and detail["status"] == "COMPLETED"
    assert stored_media(session_factory, storage) == NOTHING
    # The origin can be paused as well; the organization cannot lift that pause.
    assert set_pause(client, admin_tokens, False).status_code == 200
    with monkeypatch.context() as patch:
        patch.setattr(get_settings(), "pilot_paused", True)
        assert error_code(start_new()) == "PILOT_PAUSED"
        shown = client.get(f"{API}/organization-settings", headers=bearer(admin_tokens)).json()
        assert shown["processing"]["paused"] is True
        # Nor can it leave LOCAL_ONLY while the origin is paused.
        switched = set_pause(client, admin_tokens, False, "SERVER_ASSISTED")
        assert switched.status_code == 409 and error_code(switched) == "PILOT_PAUSED"
    # The pause is lifted: the next attempt starts, still on the device only.
    started = start_new()
    assert started.status_code == 201 and started.json()["processing_profile"] == "LOCAL_ONLY"
    assert run(profiles()) == ["LOCAL_ONLY", "LOCAL_ONLY"]
    # A pause belongs to LOCAL_ONLY: it is not a setting of a server-assisted organization.
    assert set_pause(client, admin_tokens, False, "SERVER_ASSISTED").status_code == 200
    conflict = set_pause(client, admin_tokens, True, "SERVER_ASSISTED")
    assert conflict.status_code == 409 and error_code(conflict) == "POLICY_CONFLICT"
