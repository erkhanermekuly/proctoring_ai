"""HYB-01 (ADR-013): the HYBRID_IDENTITY profile and its policy, acceptance criterion H01.

Matrix «profile × phase × route × role»: media is open only for the hybrid identity probe of a
HYBRID_IDENTITY attempt in IDENTITY_CHECK; unknown and conflicting settings are refused; the
profile of an attempt cannot be relaxed; admission comes from the server's record only.
"""

import importlib.util
import re
from pathlib import Path

import pytest
from sqlalchemy import select

from app.config import Settings, get_settings
from app.event_catalog import CLIENT_EVENT_TYPES
from app.middleware import MEDIA_ROUTES
from app.models import (
    ExamSession,
    LocalIdentityConfirmation,
    Organization,
    ProctoringEvent,
    ProctoringIncident,
    SessionStatus,
)
from app.processing_policy import (
    HYBRID_IDENTITY,
    HYBRID_IDENTITY_PROBE,
    LOCAL_ONLY,
    SERVER_ASSISTED,
    SERVER_MEDIA_PURPOSES,
    effective_profile,
    ensure_deployment_compatible,
    media_purpose_allowed,
)
from app.risk_engine import calculate_risk
from app.schemas import LocalEventInput
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam
from tests.helpers_proctoring import create_clip, run
from tests.test_processing_policy import SETTINGS_URL, choose_profile, enroll_mfa, error_code
from tests.test_risk_engine import event as risk_event
from tests.test_route_security import PREFIX

API = "/api/v1"
PROFILES = (SERVER_ASSISTED, LOCAL_ONLY, HYBRID_IDENTITY, "FUTURE")
PURPOSES = (HYBRID_IDENTITY_PROBE, *sorted(SERVER_MEDIA_PURPOSES), "UNKNOWN")
SYSTEM_CHECK = dict(
    camera=True,
    microphone=True,
    screen_share=False,
    browser_supported=True,
    network_ok=True,
    performance_ok=True,
    details={"source": "synthetic"},
)


@pytest.fixture
def media_off(monkeypatch):
    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)


def expected(deployment: str, profile: str, status: SessionStatus, purpose: str) -> bool:
    """The policy of ADR-013 written out independently of the implementation."""
    if purpose == HYBRID_IDENTITY_PROBE:
        return (
            profile == HYBRID_IDENTITY
            and deployment != LOCAL_ONLY
            and status == SessionStatus.IDENTITY_CHECK
        )
    if purpose in SERVER_MEDIA_PURPOSES:
        return deployment == SERVER_ASSISTED and profile == SERVER_ASSISTED
    return False


@pytest.mark.parametrize("deployment", (SERVER_ASSISTED, LOCAL_ONLY, HYBRID_IDENTITY))
def test_media_permission_matrix_by_profile_phase_and_purpose(deployment, monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", deployment)
    for profile in PROFILES:
        for status in SessionStatus:
            session = ExamSession(processing_profile=profile, status=status)
            for purpose in PURPOSES:
                assert media_purpose_allowed(session, purpose) is expected(
                    deployment, profile, status, purpose
                ), (deployment, profile, status, purpose)


def test_hybrid_probe_is_closed_after_admission_and_in_every_later_phase():
    later = [s for s in SessionStatus if s != SessionStatus.IDENTITY_CHECK]
    for status in later:
        session = ExamSession(processing_profile=HYBRID_IDENTITY, status=status)
        assert not media_purpose_allowed(session, HYBRID_IDENTITY_PROBE), status
    # Attempts created before the policy are SERVER_ASSISTED and never get the hybrid probe.
    legacy = ExamSession(processing_profile=None, status=SessionStatus.IDENTITY_CHECK)
    assert not media_purpose_allowed(legacy, HYBRID_IDENTITY_PROBE)


@pytest.mark.parametrize(
    ("deployment", "stored", "effective"),
    [
        (SERVER_ASSISTED, None, SERVER_ASSISTED),
        (SERVER_ASSISTED, HYBRID_IDENTITY, HYBRID_IDENTITY),
        (SERVER_ASSISTED, "FUTURE", "FUTURE"),
        (HYBRID_IDENTITY, None, HYBRID_IDENTITY),
        (HYBRID_IDENTITY, SERVER_ASSISTED, HYBRID_IDENTITY),
        (HYBRID_IDENTITY, LOCAL_ONLY, LOCAL_ONLY),
        (HYBRID_IDENTITY, "FUTURE", HYBRID_IDENTITY),
        (LOCAL_ONLY, HYBRID_IDENTITY, LOCAL_ONLY),
        (LOCAL_ONLY, SERVER_ASSISTED, LOCAL_ONLY),
    ],
)
def test_origin_profile_is_a_floor(deployment, stored, effective, monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", deployment)
    controls = {"processing": {"profile": stored}} if stored else {}
    assert effective_profile(controls) == effective


def test_startup_rejects_hybrid_origin_with_recording_or_live_view():
    base = dict(processing_profile=HYBRID_IDENTITY, session_recording_enabled=False)
    with pytest.raises(RuntimeError, match="HYBRID_IDENTITY conflicts with LIVE_VIEW_ENABLED"):
        ensure_deployment_compatible(Settings(**base, live_view_enabled=True))
    ensure_deployment_compatible(Settings(**base, live_view_enabled=False))
    with pytest.raises(ValueError):
        Settings(processing_profile="HYBRID")


def test_organization_choices_on_each_origin(client, admin_tokens, media_off, monkeypatch):
    assert choose_profile(client, admin_tokens, HYBRID_IDENTITY).status_code == 200
    described = client.get(SETTINGS_URL, headers=bearer(admin_tokens)).json()
    assert described["values"]["processing"] == {"profile": HYBRID_IDENTITY, "paused": False}
    monkeypatch.setattr(get_settings(), "processing_profile", HYBRID_IDENTITY)
    refused = choose_profile(client, admin_tokens, SERVER_ASSISTED)
    assert refused.status_code == 409 and error_code(refused) == "POLICY_CONFLICT"
    assert refused.json()["detail"]["conflicts"] == ["PROCESSING_PROFILE"]
    # A stricter profile than the origin's is allowed.
    assert choose_profile(client, admin_tokens, LOCAL_ONLY).status_code == 200
    monkeypatch.setattr(get_settings(), "processing_profile", LOCAL_ONLY)
    refused = choose_profile(client, admin_tokens, HYBRID_IDENTITY)
    assert refused.status_code == 409 and refused.json()["detail"]["conflicts"] == [
        "PROCESSING_PROFILE"
    ]


def test_hybrid_conflicts_with_live_view_like_local_only(client, admin_tokens):
    refused = choose_profile(client, admin_tokens, HYBRID_IDENTITY)
    assert refused.status_code == 409 and refused.json()["detail"]["conflicts"] == [
        "LIVE_VIEW_ENABLED"
    ]


def test_pause_locks_the_hybrid_profile(client, admin_tokens, media_off):
    admin = bearer(admin_tokens)
    current = client.get(SETTINGS_URL, headers=admin).json()
    current["values"]["processing"] = {"profile": HYBRID_IDENTITY, "paused": True}
    paused = client.put(
        SETTINGS_URL,
        headers=admin,
        json={"revision": current["revision"], "values": current["values"]},
    )
    assert paused.status_code == 200, paused.text
    # Switching between the local profiles is a separate decision: not while paused.
    moved = choose_profile(client, admin_tokens, LOCAL_ONLY)
    assert moved.status_code == 409 and error_code(moved) == "PILOT_PAUSED"


def hybrid_attempt(client, admin_tokens, teacher_tokens, student_tokens, session_factory, **exam):
    """A HYBRID_IDENTITY attempt after consent and the equipment check."""
    assert choose_profile(client, admin_tokens, HYBRID_IDENTITY).status_code == 200
    enroll_mfa(session_factory)
    student = bearer(student_tokens)
    created_exam = create_published_exam(client, teacher_tokens, with_essay=False, **exam)
    assignment = assign(client, teacher_tokens, created_exam["exam_id"], "student-a")
    created = client.post(f"{API}/sessions", headers=student, json={"assignment_id": assignment})
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    consent = client.post(
        f"{API}/sessions/{sid}/consent",
        headers=student,
        json={"accepted": True, "policy_version": "1.0"},
    )
    assert consent.status_code == 204, consent.text
    checked = client.post(f"{API}/sessions/{sid}/system-check", headers=student, json=SYSTEM_CHECK)
    assert checked.status_code == 200, checked.text
    return created.json(), checked.json()


def test_attempt_freezes_hybrid_and_identity_check_is_mandatory(
    client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory
):
    # The exam itself does not ask for an identity check: the profile does.
    created, checked = hybrid_attempt(
        client,
        admin_tokens,
        teacher_tokens,
        student_tokens,
        session_factory,
        requires_identity_check=False,
    )
    assert created["processing_profile"] == HYBRID_IDENTITY
    assert created["policy_version"] == "hybrid-1"
    assert checked["status"] == "IDENTITY_CHECK"
    sid = created["id"]
    detail = client.get(f"{API}/sessions/{sid}", headers=bearer(student_tokens)).json()
    assert detail["proctoring"]["processing_profile"] == HYBRID_IDENTITY
    assert detail["proctoring"]["full_recording"] is False
    me = client.get(f"{API}/auth/me", headers=bearer(student_tokens)).json()
    assert me["mfa_required"] is True and me["face_required"] is False


def test_hybrid_attempt_keeps_its_profile_and_media_stays_closed(
    client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory
):
    created, _ = hybrid_attempt(
        client, admin_tokens, teacher_tokens, student_tokens, session_factory
    )
    sid, student = created["id"], bearer(student_tokens)
    # The organization relaxes its profile: the attempt keeps the frozen one.
    assert choose_profile(client, admin_tokens, SERVER_ASSISTED).status_code == 200
    detail = client.get(f"{API}/sessions/{sid}", headers=student).json()
    assert detail["processing_profile"] == HYBRID_IDENTITY
    assert detail["config_hash"] == created["config_hash"]
    # The old routes are not a way around the policy, even in IDENTITY_CHECK.
    for method, path in (
        ("PUT", f"/sessions/{sid}/identity-check"),
        ("POST", f"/sessions/{sid}/identity-probe"),
    ):
        refused = client.request(
            method,
            API + path,
            headers={**student, "Content-Type": "image/jpeg"},
            content=b"synthetic",
        )
        assert refused.status_code == 403, (path, refused.text)
        assert error_code(refused) == "MEDIA_DISABLED", path
    clip = create_clip(client, student_tokens, sid, key="synthetic-clip", triggers=["1"])
    assert clip.status_code == 403 and error_code(clip) == "MEDIA_DISABLED"
    # A device confirmation of LOCAL_ONLY is not an identity method of this profile.
    challenge = client.post(f"{API}/sessions/{sid}/identity-local/challenge", headers=student)
    assert challenge.status_code == 409 and error_code(challenge) == "POLICY_CONFLICT"


def test_admission_by_staff_and_start_by_the_server_record(
    client,
    admin_tokens,
    teacher_tokens,
    student_tokens,
    proctor_tokens,
    media_off,
    session_factory,
):
    created, _ = hybrid_attempt(
        client, admin_tokens, teacher_tokens, student_tokens, session_factory
    )
    sid, student = created["id"], bearer(student_tokens)
    url = f"{API}/sessions/{sid}/identity-hybrid/in-person"
    early = client.post(f"{API}/sessions/{sid}/start", headers=student)
    assert early.status_code == 409 and error_code(early) == "IDENTITY_CHECK_REQUIRED"
    # The student cannot confirm themselves (no identity.review), nor without the document.
    own = client.post(url, headers=student, json={"document_checked": True})
    assert own.status_code == 403
    proctor = bearer(proctor_tokens)
    assert client.post(url, headers=proctor, json={"document_checked": False}).status_code == 422
    confirmed = client.post(url, headers=proctor, json={"document_checked": True})
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["status"] == "READY"
    again = client.post(url, headers=proctor, json={"document_checked": True})
    assert again.status_code == 409 and error_code(again) == "SESSION_STATE_INVALID"
    started = client.post(f"{API}/sessions/{sid}/start", headers=student)
    assert started.status_code == 200, started.text
    assert started.json()["processing_profile"] == HYBRID_IDENTITY

    async def records():
        async with session_factory() as db:
            return list(
                await db.scalars(
                    select(LocalIdentityConfirmation.method).where(
                        LocalIdentityConfirmation.session_id == sid
                    )
                )
            )

    assert run(records()) == ["IN_PERSON"]


def test_start_refuses_ready_without_an_admission_record(
    client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory
):
    """READY set around the identity decision (a bug, a restored backup) does not admit."""
    created, _ = hybrid_attempt(
        client, admin_tokens, teacher_tokens, student_tokens, session_factory
    )
    sid = created["id"]

    async def force_ready():
        async with session_factory() as db:
            (await db.get(ExamSession, sid)).status = SessionStatus.READY
            await db.commit()

    run(force_ready())
    refused = client.post(f"{API}/sessions/{sid}/start", headers=bearer(student_tokens))
    assert refused.status_code == 409 and error_code(refused) == "IDENTITY_CHECK_REQUIRED"


def test_hybrid_route_refuses_other_profiles(
    client, admin_tokens, teacher_tokens, student_tokens, proctor_tokens, media_off, session_factory
):
    assert choose_profile(client, admin_tokens, LOCAL_ONLY).status_code == 200
    enroll_mfa(session_factory)
    exam = create_published_exam(
        client, teacher_tokens, with_essay=False, requires_identity_check=True
    )
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    student = bearer(student_tokens)
    sid = client.post(
        f"{API}/sessions", headers=student, json={"assignment_id": assignment}
    ).json()["id"]
    client.post(
        f"{API}/sessions/{sid}/consent",
        headers=student,
        json={"accepted": True, "policy_version": "1.0"},
    )
    client.post(f"{API}/sessions/{sid}/system-check", headers=student, json=SYSTEM_CHECK)
    refused = client.post(
        f"{API}/sessions/{sid}/identity-hybrid/in-person",
        headers=bearer(proctor_tokens),
        json={"document_checked": True},
    )
    assert refused.status_code == 409 and error_code(refused) == "POLICY_CONFLICT"


def test_hybrid_events_use_the_closed_schema_of_its_version(
    client,
    admin_tokens,
    teacher_tokens,
    student_tokens,
    proctor_tokens,
    media_off,
    session_factory,
):
    created, _ = hybrid_attempt(
        client, admin_tokens, teacher_tokens, student_tokens, session_factory
    )
    sid, student = created["id"], bearer(student_tokens)
    client.post(
        f"{API}/sessions/{sid}/identity-hybrid/in-person",
        headers=bearer(proctor_tokens),
        json={"document_checked": True},
    )
    assert client.post(f"{API}/sessions/{sid}/start", headers=student).status_code == 200
    event = dict(
        client_id="evt-1",
        seq=1,
        event_type="TAB_HIDDEN",
        offset_ms=1000,
        duration_ms=0,
        model_version="browser-1",
    )
    url = f"{API}/sessions/{sid}/events"
    wrong = client.post(url, headers=student, json={**event, "policy_version": "local-1"})
    assert wrong.status_code == 422 and error_code(wrong) == "LOCAL_EVENT_REQUIRED"
    legacy = client.post(
        url,
        headers=student,
        json={
            "events": [
                {
                    "sequence_number": 1,
                    "event_type": "TAB_HIDDEN",
                    "source": "browser",
                    "started_at": "2026-12-21T10:00:00Z",
                }
            ]
        },
    )
    assert legacy.status_code == 422 and error_code(legacy) == "LOCAL_EVENT_REQUIRED"
    accepted = client.post(url, headers=student, json={**event, "policy_version": "hybrid-1"})
    assert accepted.status_code == 200, accepted.text
    # A lost template or model is a technical event of this policy: no violation, no risk.
    lost = {**event, "client_id": "evt-2", "seq": 2, "event_type": "IDENTITY_UNAVAILABLE"}
    forged = {**lost, "policy_version": "hybrid-1", "model_version": "browser-1"}
    assert client.post(url, headers=student, json=forged).status_code == 422
    lost = {**lost, "policy_version": "hybrid-1", "model_version": "identity-1"}
    first = client.post(url, headers=student, json=lost)
    again = client.post(url, headers=student, json=lost)
    assert (first.status_code, again.status_code) == (200, 200), first.text
    assert first.json()["event_ids"] == again.json()["event_ids"]

    async def stored():
        async with session_factory() as db:
            events = await db.scalars(
                select(ProctoringEvent).where(ProctoringEvent.event_type == "IDENTITY_UNAVAILABLE")
            )
            incidents = await db.scalars(
                select(ProctoringIncident).where(ProctoringIncident.session_id == sid)
            )
            return (
                [str(row.severity) for row in events],
                {(row.primary_event_type, str(row.kind)) for row in incidents},
            )

    severities, incidents = run(stored())
    assert severities == ["technical"]
    assert ("IDENTITY_UNAVAILABLE", "TECHNICAL") in incidents
    risk = calculate_risk([risk_event("IDENTITY_UNAVAILABLE")])
    assert risk.score == 0 and risk.technical_events == ["IDENTITY_UNAVAILABLE"]


def test_the_frozen_local_schema_does_not_know_the_hybrid_event():
    event = dict(
        client_id="evt-1",
        seq=1,
        event_type="IDENTITY_UNAVAILABLE",
        offset_ms=0,
        duration_ms=0,
        model_version="identity-1",
    )
    assert LocalEventInput(**event, policy_version="hybrid-1")
    with pytest.raises(ValueError, match="model_version"):
        LocalEventInput(**event, policy_version="local-1")
    # SERVER_ASSISTED batches do not take it either.
    assert "IDENTITY_UNAVAILABLE" not in CLIENT_EVENT_TYPES


def test_paused_hybrid_pilot_starts_no_attempt(
    client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory, monkeypatch
):
    assert choose_profile(client, admin_tokens, HYBRID_IDENTITY).status_code == 200
    enroll_mfa(session_factory)
    monkeypatch.setattr(get_settings(), "pilot_paused", True)
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    refused = client.post(
        f"{API}/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment}
    )
    assert refused.status_code == 409 and error_code(refused) == "PILOT_PAUSED"


def test_hybrid_origin_refuses_media_routes_before_the_body_is_read(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", HYBRID_IDENTITY)
    for method, path in MEDIA_ROUTES:
        url = PREFIX + re.sub(r"\{[a-z_]+\}", "any", path)
        refused = client.request(method, url, content=b"\xff\xd8 raw camera frame")
        assert refused.status_code == 403, (method, path, refused.text)
        assert error_code(refused) == "MEDIA_DISABLED"
    policy = client.get(f"{PREFIX}/processing-policy").json()
    assert policy == {"profile": HYBRID_IDENTITY, "policy_version": "hybrid-1"}


def test_unknown_stored_profile_on_a_hybrid_origin_falls_back_to_the_origin(
    client, admin_tokens, media_off, session_factory, monkeypatch
):
    monkeypatch.setattr(get_settings(), "processing_profile", HYBRID_IDENTITY)

    async def corrupt():
        async with session_factory() as db:
            (await db.get(Organization, "org-a")).controls = {"processing": {"profile": "FUTURE"}}
            await db.commit()

    run(corrupt())
    described = client.get(SETTINGS_URL, headers=bearer(admin_tokens)).json()
    assert described["values"]["processing"]["profile"] == HYBRID_IDENTITY


def isolation_script():
    path = Path(__file__).resolve().parents[3] / "infra/scripts/check-pilot-isolation.py"
    if not path.exists():
        pytest.skip("infra/ is not available")
    spec = importlib.util.spec_from_file_location("check_pilot_isolation", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    ("profile", "accepted"),
    [(LOCAL_ONLY, True), (HYBRID_IDENTITY, True), (SERVER_ASSISTED, False), ("FUTURE", False)],
)
def test_pilot_isolation_accepts_the_local_profiles(profile, accepted):
    script = isolation_script()
    pilot = {key: f"pilot-{key}" for key in script.DISTINCT}
    pilot.update(
        PROCESSING_PROFILE=profile, SESSION_RECORDING_ENABLED="false", LIVE_VIEW_ENABLED="false"
    )
    main = {key: f"main-{key}" for key in script.DISTINCT}
    found = [item for item in script.problems(main, pilot) if item.startswith("PROCESSING_")]
    assert (found == []) is accepted, found
