"""HYB-02 (ADR-013): server identity check of a HYBRID_IDENTITY attempt, criterion H02.

Admission comes only from the approved procedure (one-time challenge → probe → PAD → 1:1 with
an approved reference); a wrong, expired, foreign or replayed request does not admit; a missing
model, PAD or reference sends the student to a staff member without taking a probe; the probe is
never stored, logged or returned, and the client never sees the similarity or the threshold.
"""

import hashlib
import logging

import pytest
from prometheus_client import REGISTRY, generate_latest
from sqlalchemy import func, select

from app.config import get_settings
from app.face_engine import seal_embedding
from app.face_pad import ATTACK, LIVE, UNCERTAIN, PadResult, get_pad_engine
from app.main import app
from app.models import (
    ExamSession,
    FaceReference,
    HybridIdentityAttempt,
    IdentityCheck,
    LocalIdentityConfirmation,
)
from app.timeutils import utc_now
from tests.conftest import FakeFaceEngine, bearer, login
from tests.helpers_proctoring import run
from tests.test_hybrid_policy import hybrid_attempt
from tests.test_processing_policy import choose_profile, enroll_mfa, error_code

API = "/api/v1"
JPEG = b"\xff\xd8\xff\xe0"


class FakePad:
    """PAD without a model: ``SPOOF`` in the frame is an attack, ``BLUR`` is uncertain."""

    version = "fake-pad-v1"

    def __init__(self) -> None:
        self.calls = 0

    def assess(self, image: bytes) -> PadResult:
        self.calls += 1
        if b"SPOOF" in image:
            return PadResult(ATTACK)
        if b"BLUR" in image:
            return PadResult(UNCERTAIN)
        return PadResult(LIVE)


@pytest.fixture
def media_off(monkeypatch):
    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)


@pytest.fixture
def pad(client):  # noqa: ARG001 — the client fixture clears the overrides afterwards
    engine = FakePad()
    app.dependency_overrides[get_pad_engine] = lambda: engine
    return engine


def frame(person: str = "alice", extra: bytes = b"") -> bytes:
    return JPEG + f"PERSON:{person}".encode() + extra + b"\x00" * 64


def add_reference(session_factory, *, source="IN_PERSON", person="alice", organization="org-a"):
    embedding = FakeFaceEngine().analyze(f"PERSON:{person}".encode()).embedding

    async def create():
        async with session_factory() as db:
            db.add(
                FaceReference(
                    organization_id=organization,
                    user_id="student-a",
                    status="ACTIVE",
                    object_key=f"tenant/{organization}/face/{person}-{source}",
                    media_type="image/jpeg",
                    sha256="0" * 64,
                    size_bytes=1,
                    embedding_encrypted=seal_embedding(embedding),
                    model_version=FakeFaceEngine.model_version,
                    consent_version="1",
                    source=source,
                )
            )
            await db.commit()

    run(create())


@pytest.fixture
def pending(client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory):
    """A HYBRID_IDENTITY attempt in IDENTITY_CHECK."""
    created, checked = hybrid_attempt(
        client, admin_tokens, teacher_tokens, student_tokens, session_factory
    )
    assert checked["status"] == "IDENTITY_CHECK"
    return created["id"]


def challenge(client, student_tokens, sid):
    return client.post(
        f"{API}/sessions/{sid}/identity-hybrid/challenge", headers=bearer(student_tokens)
    )


def verify(client, student_tokens, sid, token, body, content_type="image/jpeg", **headers):
    return client.post(
        f"{API}/sessions/{sid}/identity-hybrid/verify",
        headers={
            **bearer(student_tokens),
            "Content-Type": content_type,
            "X-Identity-Challenge": token,
            **headers,
        },
        content=body,
    )


def attempt_rows(session_factory, sid):
    async def load():
        async with session_factory() as db:
            return list(
                await db.scalars(
                    select(HybridIdentityAttempt)
                    .where(HybridIdentityAttempt.session_id == sid)
                    .order_by(HybridIdentityAttempt.created_at)
                )
            )

    return run(load())


def count(session_factory, model, sid):
    async def load():
        async with session_factory() as db:
            return await db.scalar(select(func.count(model.id)).where(model.session_id == sid))

    return run(load())


def test_server_check_admits_by_a_receipt_and_keeps_nothing_of_the_probe(
    client,
    student_tokens,
    proctor_tokens,
    pending,
    pad,
    face_engine,
    storage,
    session_factory,
    caplog,
):
    add_reference(session_factory)
    objects = dict(storage.objects)
    caplog.set_level(logging.DEBUG)
    issued = challenge(client, student_tokens, pending)
    assert issued.status_code == 200, issued.text
    assert issued.json()["attempts_left"] == 3
    probe = frame()
    result = verify(client, student_tokens, pending, issued.json()["challenge"], probe)
    assert result.status_code == 200, result.text
    body = result.json()
    assert set(body) == {"outcome", "attempts_left", "receipt_id", "status"}
    assert body["outcome"] == "VERIFIED" and body["status"] == "READY"
    assert body["receipt_id"]
    # Nothing of the probe or the model leaves the server or stays on it.
    assert "similarity" not in result.text and "threshold" not in result.text
    assert storage.objects == objects
    assert count(session_factory, IdentityCheck, pending) == 0
    assert b"PERSON:alice" not in caplog.text.encode()
    (row,) = attempt_rows(session_factory, pending)
    assert row.id == body["receipt_id"] and row.admitted_session_id == pending
    assert (row.outcome, row.algorithm_version, row.pad_version) == (
        "VERIFIED",
        "fake-face-v1",
        "fake-pad-v1",
    )
    assert row.challenge_hash == hashlib.sha256(issued.json()["challenge"].encode()).hexdigest()

    async def methods():
        async with session_factory() as db:
            return list(
                await db.scalars(
                    select(LocalIdentityConfirmation.method).where(
                        LocalIdentityConfirmation.session_id == pending
                    )
                )
            )

    assert run(methods()) == ["SERVER_1TO1"]
    history = client.get(
        f"{API}/sessions/{pending}/identity-hybrid", headers=bearer(proctor_tokens)
    )
    assert history.status_code == 200
    assert [(h["outcome"], h["admitted"]) for h in history.json()] == [("VERIFIED", True)]
    assert "similarity" not in history.text
    own = client.get(f"{API}/sessions/{pending}/identity-hybrid", headers=bearer(student_tokens))
    assert own.status_code == 403
    started = client.post(f"{API}/sessions/{pending}/start", headers=bearer(student_tokens))
    assert started.status_code == 200, started.text
    # After admission the check is closed: no new challenge, no new probe.
    closed = challenge(client, student_tokens, pending)
    assert closed.status_code == 409 and error_code(closed) == "SESSION_STATE_INVALID"


def test_replay_returns_the_same_decision_without_a_new_one(
    client, student_tokens, pending, pad, face_engine, session_factory
):
    add_reference(session_factory)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    first = verify(client, student_tokens, pending, token, frame()).json()
    calls = (face_engine.calls, pad.calls)
    again = verify(client, student_tokens, pending, token, frame("mallory"))
    assert again.status_code == 200 and again.json() == first
    assert (face_engine.calls, pad.calls) == calls
    assert len(attempt_rows(session_factory, pending)) == 1
    assert count(session_factory, LocalIdentityConfirmation, pending) == 1


def test_a_claimed_challenge_in_flight_is_not_processed_twice(
    client, student_tokens, pending, pad, face_engine, session_factory
):
    """A concurrent request that lost the claim never reads the body or runs the model."""
    add_reference(session_factory)
    token = challenge(client, student_tokens, pending).json()["challenge"]

    async def claim():
        async with session_factory() as db:
            row = await db.scalar(select(HybridIdentityAttempt))
            row.used_at = utc_now()
            await db.commit()

    run(claim())
    busy = verify(client, student_tokens, pending, token, frame())
    assert busy.status_code == 409 and error_code(busy) == "IDENTITY_VERIFICATION_IN_PROGRESS"
    assert face_engine.calls == 0 and pad.calls == 0


@pytest.mark.parametrize(
    ("with_pad", "source", "reason"),
    [(False, "IN_PERSON", "PAD_UNAVAILABLE"), (True, None, "NO_APPROVED_REFERENCE")],
)
def test_without_pad_or_an_approved_reference_no_probe_is_taken(
    client,
    student_tokens,
    proctor_tokens,
    pending,
    face_engine,
    session_factory,
    with_pad,
    source,
    reason,
):
    if with_pad:
        app.dependency_overrides[get_pad_engine] = FakePad
    # A self-captured reference (source NULL) is not a source for admission.
    add_reference(session_factory, source=source)
    refused = challenge(client, student_tokens, pending)
    assert refused.status_code == 409
    assert error_code(refused) == "IDENTITY_SERVER_CHECK_UNAVAILABLE"
    assert refused.json()["detail"]["reason"] == reason
    assert face_engine.calls == 0
    confirmed = client.post(
        f"{API}/sessions/{pending}/identity-hybrid/in-person",
        headers=bearer(proctor_tokens),
        json={"document_checked": True},
    )
    assert confirmed.status_code == 200 and confirmed.json()["status"] == "READY"


def test_reference_of_another_organization_is_not_used(
    client, student_tokens, pending, pad, session_factory
):
    add_reference(session_factory, organization="org-b")
    refused = challenge(client, student_tokens, pending)
    assert refused.json()["detail"]["reason"] == "NO_APPROVED_REFERENCE"


def test_no_match_retries_within_the_limit_then_a_staff_member_decides(
    client, student_tokens, proctor_tokens, pending, pad, session_factory
):
    add_reference(session_factory)
    seen = []
    for _ in range(3):
        token = challenge(client, student_tokens, pending).json()["challenge"]
        result = verify(client, student_tokens, pending, token, frame("bob")).json()
        seen.append((result["outcome"], result["attempts_left"], result["status"]))
    assert seen == [
        ("RETRY", 2, "IDENTITY_CHECK"),
        ("RETRY", 1, "IDENTITY_CHECK"),
        ("MANUAL_REVIEW", 0, "IDENTITY_CHECK"),
    ]
    exhausted = challenge(client, student_tokens, pending)
    assert exhausted.status_code == 409 and error_code(exhausted) == "IDENTITY_ATTEMPTS_EXHAUSTED"
    early = client.post(f"{API}/sessions/{pending}/start", headers=bearer(student_tokens))
    assert early.status_code == 409 and error_code(early) == "IDENTITY_CHECK_REQUIRED"
    assert [row.reason for row in attempt_rows(session_factory, pending)] == ["NO_MATCH"] * 3
    confirmed = client.post(
        f"{API}/sessions/{pending}/identity-hybrid/in-person",
        headers=bearer(proctor_tokens),
        json={"document_checked": True},
    )
    assert confirmed.status_code == 200


@pytest.mark.parametrize(
    ("probe", "outcome", "reason"),
    [
        (frame(extra=b"SPOOF"), "MANUAL_REVIEW", "PAD_ATTACK_SUSPECTED"),
        (frame(extra=b"BLUR"), "RETRY", "PAD_UNCERTAIN"),
        (JPEG + b"\x00" * 64, "RETRY", "NO_FACE"),
        (JPEG + b"MULTI" + b"\x00" * 64, "RETRY", "MULTIPLE_FACES"),
    ],
)
def test_pad_and_unusable_frames_never_admit(
    client, student_tokens, pending, pad, session_factory, probe, outcome, reason
):
    add_reference(session_factory)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    result = verify(client, student_tokens, pending, token, probe).json()
    assert (result["outcome"], result["status"], result["receipt_id"]) == (
        outcome,
        "IDENTITY_CHECK",
        None,
    )
    assert attempt_rows(session_factory, pending)[0].reason == reason
    assert count(session_factory, LocalIdentityConfirmation, pending) == 0


def test_challenge_must_be_present_valid_and_fresh(
    client, student_tokens, pending, pad, session_factory
):
    add_reference(session_factory)
    for token in ("", "forged-token"):
        refused = verify(client, student_tokens, pending, token, frame())
        assert refused.status_code == 422 and error_code(refused) == "IDENTITY_CHALLENGE_INVALID"
    token = challenge(client, student_tokens, pending).json()["challenge"]

    async def expire():
        async with session_factory() as db:
            row = await db.scalar(select(HybridIdentityAttempt))
            row.expires_at = utc_now()
            await db.commit()

    run(expire())
    late = verify(client, student_tokens, pending, token, frame())
    assert late.status_code == 422 and error_code(late) == "IDENTITY_CHALLENGE_EXPIRED"
    assert attempt_rows(session_factory, pending)[0].used_at is None


def test_another_student_cannot_use_the_attempt_or_its_challenge(
    client, student_tokens, pending, pad, session_factory
):
    add_reference(session_factory)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    other = login(client, "student-a2@example.edu")
    enroll_mfa(session_factory, "student-a2")
    refused = verify(client, other, pending, token, frame())
    assert refused.status_code == 404
    assert attempt_rows(session_factory, pending)[0].used_at is None


def test_size_and_format_are_checked_before_the_body_and_keep_the_challenge(
    client, student_tokens, pending, pad, face_engine, session_factory
):
    add_reference(session_factory)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    large = verify(client, student_tokens, pending, token, JPEG + b"\x00" * (2 * 1024 * 1024 + 1))
    assert large.status_code == 413 and error_code(large) == "IDENTITY_CAPTURE_TOO_LARGE"
    wrong = verify(client, student_tokens, pending, token, frame(), content_type="image/webp")
    assert wrong.status_code == 415
    assert face_engine.calls == 0
    assert attempt_rows(session_factory, pending)[0].used_at is None
    ok = verify(client, student_tokens, pending, token, frame())
    assert ok.json()["outcome"] == "VERIFIED"


def test_broken_capture_spends_the_attempt_without_a_decision_on_identity(
    client, student_tokens, pending, pad, face_engine, session_factory
):
    add_reference(session_factory)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    broken = verify(
        client, student_tokens, pending, token, frame(), **{"X-Content-Sha256": "0" * 64}
    )
    assert broken.status_code == 422 and error_code(broken) == "IDENTITY_CAPTURE_INTEGRITY"
    (row,) = attempt_rows(session_factory, pending)
    assert (row.outcome, row.reason) == ("RETRY", "CAPTURE_INVALID")
    assert face_engine.calls == 0


def test_local_only_origin_refuses_the_probe_before_the_body(client, monkeypatch):
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")
    refused = client.post(
        f"{API}/sessions/any/identity-hybrid/verify", content=b"\xff\xd8 raw camera frame"
    )
    assert refused.status_code == 403 and error_code(refused) == "MEDIA_DISABLED"


def test_other_profiles_cannot_take_a_probe(
    client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory
):
    from tests.helpers import assign, create_published_exam
    from tests.test_hybrid_policy import SYSTEM_CHECK

    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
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
    refused = challenge(client, student_tokens, sid)
    assert refused.status_code == 409 and error_code(refused) == "POLICY_CONFLICT"


def test_engine_failure_is_recorded_and_never_admits(
    client, student_tokens, pending, pad, face_engine, session_factory, monkeypatch, caplog
):
    add_reference(session_factory)

    def broken(image):
        raise RuntimeError(f"decoder failed on {image!r}")

    monkeypatch.setattr(face_engine, "analyze", broken)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    failed = verify(client, student_tokens, pending, token, frame())
    assert failed.status_code == 200
    assert (failed.json()["outcome"], failed.json()["status"]) == ("UNAVAILABLE", "IDENTITY_CHECK")
    assert attempt_rows(session_factory, pending)[0].reason == "ENGINE_ERROR"
    assert "PERSON:alice" not in caplog.text
    # The replay returns the stored outcome instead of hanging "in progress".
    assert verify(client, student_tokens, pending, token, frame()).json() == failed.json()


def test_staff_confirmation_during_the_check_gives_only_one_admission(
    client, student_tokens, proctor_tokens, pending, session_factory
):
    """A staff member confirms while the model is running: the probe must not admit again."""
    add_reference(session_factory)

    class ConfirmingPad(FakePad):
        def assess(self, image: bytes) -> PadResult:
            async def confirm():
                async with session_factory() as db:
                    row = await db.get(ExamSession, pending)
                    row.status = "READY"
                    db.add(
                        LocalIdentityConfirmation(
                            organization_id=row.organization_id,
                            session_id=row.id,
                            user_id=row.student_id,
                            method="IN_PERSON",
                        )
                    )
                    await db.commit()

            run(confirm())
            return super().assess(image)

    app.dependency_overrides[get_pad_engine] = ConfirmingPad
    token = challenge(client, student_tokens, pending).json()["challenge"]
    result = verify(client, student_tokens, pending, token, frame())
    assert result.status_code == 200, result.text
    assert (result.json()["status"], result.json()["receipt_id"]) == ("READY", None)
    assert count(session_factory, LocalIdentityConfirmation, pending) == 1


def test_student_learns_how_the_identity_was_confirmed(
    client, pending, student_tokens, session_factory, pad
):
    """The browser may build a template by itself only after a staff member's confirmation."""
    url = f"{API}/me/sessions/{pending}/identity-status"
    student = bearer(student_tokens)
    before = client.get(url, headers=student).json()
    assert before["session_status"] == "IDENTITY_CHECK" and before["confirmation_method"] is None
    add_reference(session_factory)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    assert verify(client, student_tokens, pending, token, frame()).json()["outcome"] == "VERIFIED"
    after = client.get(url, headers=student).json()
    assert after["session_status"] == "READY" and after["confirmation_method"] == "SERVER_1TO1"


def test_checks_are_counted_without_the_student(
    client, student_tokens, pending, pad, session_factory
):
    """HYB-12: outcomes and time for the operators, no attempt, person or similarity."""

    def counted(outcome, reason):
        labels = {"outcome": outcome, "reason": reason}
        return REGISTRY.get_sample_value("proctoring_identity_checks_total", labels) or 0

    add_reference(session_factory)
    before = counted("verified", "none"), counted("retry", "no_match")
    for person in ("bob", "alice"):
        token = challenge(client, student_tokens, pending).json()["challenge"]
        verify(client, student_tokens, pending, token, frame(person))
    assert (counted("verified", "none"), counted("retry", "no_match")) == (
        before[0] + 1,
        before[1] + 1,
    )
    assert REGISTRY.get_sample_value("proctoring_identity_checks_waiting") == 0
    text = generate_latest().decode()
    assert pending not in text and "student-a" not in text
