import inspect
import re
from pathlib import Path

import pytest
from fastapi import HTTPException
from sqlalchemy import select

from app.config import Settings, get_settings
from app.event_catalog import CLIENT_EVENT_TYPES, LOCAL_MODEL_VERSIONS
from app.media import issue_media_url
from app.middleware import MEDIA_ROUTES
from app.models import ExamSession, Organization, ProctoringEvent, User
from app.processing_policy import ensure_deployment_compatible, require_server_media
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, start_session
from tests.helpers_proctoring import create_clip, run
from tests.test_route_security import PREFIX, api_routes

SETTINGS_URL = "/api/v1/organization-settings"


def error_code(response) -> str:  # noqa: ANN001
    return response.json()["detail"]["code"]


@pytest.fixture
def media_off(monkeypatch):
    """A deployment where recording and Live View are switched off (LOCAL_ONLY is allowed)."""
    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)


def enroll_mfa(session_factory, user_id: str = "student-a") -> None:  # noqa: ANN001
    """LOCAL_ONLY makes MFA mandatory for students; the fixture student gets it enrolled."""

    async def enroll():
        async with session_factory() as db:
            (await db.get(User, user_id)).mfa_enabled_at = utc_now()
            await db.commit()

    run(enroll())


def choose_profile(client, admin_tokens, profile):  # noqa: ANN001, ANN201
    admin = bearer(admin_tokens)
    current = client.get(SETTINGS_URL, headers=admin).json()
    current["values"]["processing"]["profile"] = profile
    return client.put(
        SETTINGS_URL,
        headers=admin,
        json={"revision": current["revision"], "values": current["values"]},
    )


def test_local_origin_rejects_reference_at_first_login(client, student_tokens, monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")
    policy = client.get("/api/v1/processing-policy")
    assert policy.json() == {"profile": "LOCAL_ONLY", "policy_version": "local-1"}
    assert policy.headers["cache-control"] == "no-store"
    response = client.put(
        "/api/v1/account/face-reference",
        headers=bearer(student_tokens),
        content=b"synthetic",
    )
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "MEDIA_DISABLED"


@pytest.mark.parametrize("profile", ["LOCAL_ONLY", "unsupported"])
def test_frozen_profile_blocks_media_after_server_setting_changes(profile, monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", "SERVER_ASSISTED")
    with pytest.raises(HTTPException) as error:
        require_server_media(ExamSession(processing_profile=profile))
    assert error.value.status_code == 403
    assert error.value.detail["code"] == "MEDIA_DISABLED"


def test_local_event_replay_and_closed_schema(
    client, student_tokens, teacher_tokens, session_factory
):
    from tests.helpers_proctoring import running_session

    sid = running_session(client, teacher_tokens, student_tokens)["session_id"]

    async def freeze():
        async with session_factory() as db:
            session = await db.get(ExamSession, sid)
            session.processing_profile = "LOCAL_ONLY"
            session.policy_version = "local-1"
            await db.commit()

    run(freeze())
    headers = bearer(student_tokens)
    path = f"/api/v1/sessions/{sid}/events"
    payload = dict(
        client_id="evt-1",
        seq=1,
        event_type="TAB_HIDDEN",
        offset_ms=0,
        duration_ms=0,
        model_version="browser-1",
        policy_version="local-1",
    )
    first = client.post(path, headers=headers, json=payload)
    assert first.status_code == 200, first.text
    replay = client.post(path, headers=headers, json=payload)
    assert replay.json()["accepted"] == 0
    assert replay.json()["event_ids"] == first.json()["event_ids"]
    assert client.post(path, headers=headers, json={**payload, "duration_ms": 1}).status_code == 409
    assert (
        client.post(path, headers=headers, json={**payload, "transcript": "synthetic"}).status_code
        == 422
    )
    assert (
        client.post(
            path, headers=headers, json={**payload, "model_version": "free text"}
        ).status_code
        == 422
    )
    # The detector version comes from the catalog: a phone is never reported by "browser-1".
    phone = {**payload, "client_id": "evt-2", "seq": 2, "event_type": "PHONE_DETECTED"}
    assert client.post(path, headers=headers, json=phone).status_code == 422
    assert (
        client.post(path, headers=headers, json={**phone, "model_version": "obj-1"}).status_code
        == 200
    )
    mismatch = dict(
        client_id="evt-3",
        seq=3,
        event_type="IDENTITY_MISMATCH",
        offset_ms=1500,
        duration_ms=0,
        model_version="identity-1",
        policy_version="local-1",
    )
    assert client.post(path, headers=headers, json=mismatch).status_code == 200
    state = client.get(f"/api/v1/sessions/{sid}/sync-state", headers=headers).json()
    assert state["last_confirmed_event_sequence"] == 3
    assert state["started_at"] and state["policy_version"] == "local-1"

    async def stored():
        async with session_factory() as db:
            rows = await db.execute(
                select(ProctoringEvent)
                .where(ProctoringEvent.session_id == sid)
                .order_by(ProctoringEvent.sequence_number)
            )
            return [
                (row.event_type, row.source, sorted(row.payload_json), row.created_at)
                for row in rows.scalars()
            ]

    events = run(stored())
    assert [(kind, source) for kind, source, _, _ in events] == [
        ("TAB_HIDDEN", "browser"),
        ("PHONE_DETECTED", "client_ai"),
        ("IDENTITY_MISMATCH", "client_ai"),
    ]
    # Only the closed schema is stored; the receive time is the server's own.
    assert all(keys == sorted(payload) for _, _, keys, _ in events)
    assert all(received is not None for *_, received in events)


def test_client_and_server_share_the_local_model_catalog():
    """The browser derives model_version from the same table the server validates against."""
    source = (
        Path(__file__).resolve().parents[3] / "apps/web/src/proctoring/localEventOutbox.ts"
    ).read_text(encoding="utf-8")
    block = source.split("LOCAL_MODEL_VERSIONS:", 1)[1].split("};", 1)[0]
    assert dict(re.findall(r'^\s+([A-Z_]+): "([a-z]+-\d+)",$', block, re.M)) == LOCAL_MODEL_VERSIONS
    assert set(LOCAL_MODEL_VERSIONS) == CLIENT_EVENT_TYPES


def test_startup_rejects_incompatible_deployment():
    base = dict(processing_profile="LOCAL_ONLY", session_recording_enabled=False)
    with pytest.raises(RuntimeError, match="LIVE_VIEW_ENABLED"):
        ensure_deployment_compatible(Settings(**base, live_view_enabled=True))
    with pytest.raises(RuntimeError, match="SESSION_RECORDING_ENABLED"):
        ensure_deployment_compatible(
            Settings(**{**base, "session_recording_enabled": True}, live_view_enabled=False)
        )
    ensure_deployment_compatible(Settings(**base, live_view_enabled=False))
    # SERVER_ASSISTED keeps both features.
    ensure_deployment_compatible(Settings(session_recording_enabled=True, live_view_enabled=True))


def test_organization_profile_conflicts_with_recording_and_live_view(
    client, admin_tokens, monkeypatch
):
    described = client.get(SETTINGS_URL, headers=bearer(admin_tokens)).json()
    assert described["values"]["processing"] == {"profile": "SERVER_ASSISTED", "paused": False}
    assert described["processing"] == {
        "deployment": "SERVER_ASSISTED",
        "conflicts": ["LIVE_VIEW_ENABLED"],
        "paused": False,
    }
    refused = choose_profile(client, admin_tokens, "LOCAL_ONLY")
    assert refused.status_code == 409 and error_code(refused) == "POLICY_CONFLICT"
    assert refused.json()["detail"]["conflicts"] == ["LIVE_VIEW_ENABLED"]
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)
    monkeypatch.setattr(get_settings(), "session_recording_enabled", True)
    refused = choose_profile(client, admin_tokens, "LOCAL_ONLY")
    assert refused.json()["detail"]["conflicts"] == ["SESSION_RECORDING_ENABLED"]
    assert choose_profile(client, admin_tokens, "FUTURE").status_code == 422


def test_local_origin_is_a_floor_for_the_organization(client, admin_tokens, media_off, monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")
    described = client.get(SETTINGS_URL, headers=bearer(admin_tokens)).json()
    assert described["values"]["processing"] == {"profile": "LOCAL_ONLY", "paused": False}
    assert described["defaults"]["processing"] == {"profile": "LOCAL_ONLY", "paused": False}
    refused = choose_profile(client, admin_tokens, "SERVER_ASSISTED")
    assert refused.status_code == 409 and error_code(refused) == "POLICY_CONFLICT"
    assert refused.json()["detail"]["conflicts"] == ["PROCESSING_PROFILE"]
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200


def test_attempt_freezes_the_organization_profile(
    client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory
):
    student = bearer(student_tokens)
    assert client.get("/api/v1/auth/me", headers=student).json()["processing_profile"] == (
        "SERVER_ASSISTED"
    )
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
    # The profile applies from the first request after the change, before any attempt exists.
    me = client.get("/api/v1/auth/me", headers=student).json()
    assert me["processing_profile"] == "LOCAL_ONLY"
    assert me["mfa_required"] is True and me["face_required"] is False
    reference = client.put("/api/v1/account/face-reference", headers=student, content=b"synthetic")
    assert reference.status_code == 403 and error_code(reference) == "MEDIA_DISABLED"

    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    # The university account with MFA replaces the reference photo: no attempt without it.
    blocked = client.post("/api/v1/sessions", headers=student, json={"assignment_id": assignment})
    assert blocked.status_code == 403 and error_code(blocked) == "MFA_ENROLLMENT_REQUIRED"
    enroll_mfa(session_factory)
    created = client.post("/api/v1/sessions", headers=student, json={"assignment_id": assignment})
    assert created.status_code == 201, created.text
    frozen = {
        key: created.json()[key] for key in ("processing_profile", "policy_version", "config_hash")
    }
    assert frozen["processing_profile"] == "LOCAL_ONLY"
    assert frozen["policy_version"] == "local-1"
    assert len(frozen["config_hash"]) == 64
    sid = created.json()["id"]

    # The organization returns to SERVER_ASSISTED: the started attempt keeps its frozen policy.
    assert choose_profile(client, admin_tokens, "SERVER_ASSISTED").status_code == 200
    detail = client.get(f"/api/v1/sessions/{sid}", headers=student).json()
    assert {key: detail[key] for key in frozen} == frozen
    assert detail["proctoring"]["processing_profile"] == "LOCAL_ONLY"
    assert detail["proctoring"]["full_recording"] is False
    sync = client.get(f"/api/v1/sessions/{sid}/sync-state", headers=student).json()
    assert {key: sync[key] for key in frozen} == frozen
    snapshot = client.put(
        f"/api/v1/sessions/{sid}/identity-check",
        headers={**student, "Content-Type": "image/jpeg"},
        content=b"synthetic",
    )
    assert snapshot.status_code == 403 and error_code(snapshot) == "MEDIA_DISABLED"
    clip = create_clip(client, student_tokens, sid, key="synthetic-clip", triggers=["1"])
    assert clip.status_code == 403 and error_code(clip) == "MEDIA_DISABLED"


def test_start_and_resume_return_the_frozen_policy(
    client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory
):
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
    enroll_mfa(session_factory)
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    started = start_session(client, student_tokens, assignment)
    assert started["status"] == "IN_PROGRESS"
    assert started["processing_profile"] == "LOCAL_ONLY"
    assert started["policy_version"] == "local-1"
    repeated = client.post(
        f"/api/v1/sessions/{started['session_id']}/start", headers=bearer(student_tokens)
    ).json()
    assert repeated["config_hash"] == started["config_hash"]


def test_unknown_profile_stops_the_launch_and_closes_media(
    client, teacher_tokens, student_tokens, session_factory
):
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")

    async def corrupt():
        async with session_factory() as db:
            organization = await db.get(Organization, "org-a")
            organization.controls = {"processing": {"profile": "FUTURE"}}
            await db.commit()

    run(corrupt())
    enroll_mfa(session_factory)
    student = bearer(student_tokens)
    refused = client.post("/api/v1/sessions", headers=student, json={"assignment_id": assignment})
    assert refused.status_code == 409 and error_code(refused) == "POLICY_UNKNOWN"
    reference = client.put("/api/v1/account/face-reference", headers=student, content=b"synthetic")
    assert reference.status_code == 403 and error_code(reference) == "MEDIA_DISABLED"


def test_recorded_review_conflicts_with_local_processing(
    client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory
):
    enroll_mfa(session_factory)
    created = client.post(
        "/api/v1/policies",
        headers=bearer(admin_tokens),
        json={"name": "Recordings", "mode": "RECORDED_REVIEW"},
    )
    assert created.status_code == 201, created.text
    activated = client.post(
        f"/api/v1/policies/{created.json()['id']}/activate", headers=bearer(admin_tokens)
    )
    assert activated.status_code == 200, activated.text
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    refused = client.post(
        "/api/v1/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment}
    )
    assert refused.status_code == 409 and error_code(refused) == "POLICY_CONFLICT"
    assert refused.json()["detail"]["conflicts"] == ["PROCTORING_MODE"]


def test_local_origin_serves_teaching_media_but_no_student_media(client, storage, monkeypatch):
    storage.objects["tenant/org-a/question/q.png"] = b"question"
    storage.objects["tenant/org-a/evidence/clip.webm"] = b"clip"

    def link(kind: str, key: str) -> str:
        url, _ = issue_media_url(
            object_key=key,
            media_type="image/png",
            filename=None,
            organization_id="org-a",
            user_id="student-a",
            kind=kind,
            ref_id="synthetic",
        )
        return url

    question = link("question", "tenant/org-a/question/q.png")
    assert client.get(link("evidence", "tenant/org-a/evidence/clip.webm")).status_code == 200
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")
    assert client.get(question).content == b"question"
    for kind in ("evidence", "identity", "face_reference", "answer"):
        refused = client.get(link(kind, "tenant/org-a/evidence/clip.webm"))
        assert refused.status_code == 403 and error_code(refused) == "MEDIA_DISABLED", kind


def test_local_origin_refuses_media_routes_before_the_body_is_read(client, monkeypatch):
    """An old tab, a direct API call or another role: no media route even parses the request."""
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")
    for method, path in MEDIA_ROUTES:
        url = PREFIX + re.sub(r"\{[a-z_]+\}", "any", path)
        # No token and a body that is neither JSON nor an image: 403, not 401 or 422.
        refused = client.request(method, url, content=b"\xff\xd8 raw camera frame")
        assert refused.status_code == 403, (method, path, refused.text)
        assert error_code(refused) == "MEDIA_DISABLED"
        assert refused.headers["cache-control"] == "no-store"
    assert client.get(f"{PREFIX}/processing-policy").status_code == 200
    # The same routes are untouched on a server-assisted origin (here: authentication first).
    monkeypatch.setattr(get_settings(), "processing_profile", "SERVER_ASSISTED")
    assert client.post(f"{PREFIX}/media/presign", json={}).status_code == 401


def test_media_route_table_covers_every_guarded_handler():
    """A new handler guarded by require_server_media must also be closed at the origin level."""
    guarded = {
        (method, path.removeprefix(PREFIX))
        for method, path, route in api_routes()
        if method != "WS" and "require_server_media(" in inspect.getsource(route.endpoint)
    }
    # Question attachments stay available: the handler checks the kind of the link itself.
    guarded.discard(("GET", "/media/{token}"))
    assert guarded <= set(MEDIA_ROUTES), guarded - set(MEDIA_ROUTES)
    assert len(guarded) >= len(MEDIA_ROUTES) - 1, set(MEDIA_ROUTES) - guarded
