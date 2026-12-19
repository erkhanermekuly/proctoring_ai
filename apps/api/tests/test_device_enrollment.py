"""LOCAL_ONLY identity: in-person device enrollment and on-device confirmation (plan P0-04)."""

import base64
from datetime import timedelta

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from sqlalchemy import select

from app.models import AuditLog, DeviceEnrollment, LocalIdentityConfirmation
from app.timeutils import utc_now
from tests.conftest import bearer
from tests.helpers import assign, create_published_exam, start_session
from tests.helpers_proctoring import run
from tests.test_processing_policy import choose_profile, enroll_mfa, error_code

ENROLLMENTS = "/api/v1/account/device-enrollments"


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


class Device:
    """A browser: a non-extractable P-256 key whose public half is all the server ever sees."""

    def __init__(self) -> None:
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.public = b64url(
            self.key.public_key().public_bytes(
                serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
            )
        )

    def sign(self, challenge: str) -> str:
        r, s = decode_dss_signature(self.key.sign(challenge.encode(), ec.ECDSA(hashes.SHA256())))
        return b64url(r.to_bytes(32, "big") + s.to_bytes(32, "big"))


@pytest.fixture
def local_profile(client, admin_tokens, monkeypatch, session_factory):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
    enroll_mfa(session_factory)


def enroll(client, tokens, device: Device):  # noqa: ANN001, ANN201
    return client.post(
        ENROLLMENTS,
        headers=bearer(tokens),
        json={"public_key": device.public, "model_version": "identity-1"},
    )


def confirm(client, staff_tokens, code: str, user_id: str = "student-a"):  # noqa: ANN001, ANN201
    return client.post(
        f"/api/v1/admin/users/{user_id}/device-enrollments/confirm",
        headers=bearer(staff_tokens),
        json={"code": code},
    )


def identity_session(client, teacher_tokens, student_tokens) -> str:  # noqa: ANN001
    exam = create_published_exam(
        client, teacher_tokens, with_essay=False, requires_identity_check=True
    )
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    started = start_session(client, student_tokens, assignment)
    assert started["status"] == "IDENTITY_CHECK"
    return started["session_id"]


def test_enrollment_needs_the_local_profile_and_a_p256_key(client, student_tokens):
    refused = enroll(client, student_tokens, Device())
    assert refused.status_code == 409 and error_code(refused) == "POLICY_CONFLICT"
    listing = client.get(ENROLLMENTS, headers=bearer(student_tokens)).json()
    assert listing == {"items": [], "ttl_days": 180, "local_only": False}


def test_server_keeps_the_enrollment_fact_and_never_a_template(
    client, student_tokens, proctor_tokens, local_profile, session_factory
):
    device = Device()
    # The request schema is closed: a template, an image or any other field is refused.
    for extra in ({"template": "AAAA"}, {"embedding": [0.1] * 128}, {"photo": "data:image/jpeg"}):
        refused = client.post(
            ENROLLMENTS,
            headers=bearer(student_tokens),
            json={"public_key": device.public, "model_version": "identity-1", **extra},
        )
        assert refused.status_code == 422
    other_curve = b64url(
        ec.generate_private_key(ec.SECP384R1())
        .public_key()
        .public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    )
    invalid = client.post(
        ENROLLMENTS,
        headers=bearer(student_tokens),
        json={"public_key": other_curve, "model_version": "identity-1"},
    )
    assert invalid.status_code == 422 and error_code(invalid) == "DEVICE_KEY_INVALID"

    created = enroll(client, student_tokens, device)
    assert created.status_code == 201, created.text
    body = created.json()
    assert body["status"] == "PENDING" and len(body["code"]) == 6 and body["expires_at"] is None

    # A student cannot confirm an enrollment; a wrong code does not confirm it either.
    assert confirm(client, student_tokens, body["code"]).status_code == 403
    wrong = confirm(client, proctor_tokens, "000000" if body["code"] != "000000" else "111111")
    assert wrong.status_code == 422 and error_code(wrong) == "DEVICE_ENROLLMENT_CODE_INVALID"
    confirmed = confirm(client, proctor_tokens, body["code"])
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["status"] == "CONFIRMED" and confirmed.json()["expires_at"]
    # The code is single-use.
    again = confirm(client, proctor_tokens, body["code"])
    assert again.status_code == 409 and error_code(again) == "DEVICE_ENROLLMENT_NOT_PENDING"

    async def stored():
        async with session_factory() as db:
            row = await db.scalar(select(DeviceEnrollment))
            actions = (
                await db.scalars(
                    select(AuditLog.action).where(AuditLog.action.like("device_enrollment.%"))
                )
            ).all()
            return row, sorted(actions)

    row, actions = run(stored())
    columns = {column.name for column in DeviceEnrollment.__table__.columns}
    # Enrollment fact and device binding only: nothing that could hold a face template.
    assert columns == {
        "id",
        "organization_id",
        "user_id",
        "status",
        "public_key",
        "key_fingerprint",
        "model_version",
        "code_hash",
        "code_expires_at",
        "code_attempts",
        "created_at",
        "confirmed_by",
        "confirmed_at",
        "expires_at",
        "revoked_at",
    }
    assert row.public_key == device.public and row.confirmed_by == "proctor-a"
    assert row.code_hash is None and body["code"] not in str(vars(row))
    assert actions == ["device_enrollment.confirmed", "device_enrollment.created"]


def test_wrong_codes_revoke_the_pending_enrollment(
    client, student_tokens, proctor_tokens, local_profile
):
    code = enroll(client, student_tokens, Device()).json()["code"]
    wrong = "000000" if code != "000000" else "111111"
    answers = [confirm(client, proctor_tokens, wrong) for _ in range(5)]
    assert [answer.status_code for answer in answers] == [422, 422, 422, 422, 409]
    assert error_code(answers[-1]) == "DEVICE_ENROLLMENT_CODE_EXPIRED"
    assert confirm(client, proctor_tokens, code).status_code == 409
    assert client.get(ENROLLMENTS, headers=bearer(student_tokens)).json()["items"] == []


def test_a_new_capture_on_the_same_device_voids_the_confirmed_enrollment(
    client, student_tokens, proctor_tokens, local_profile
):
    device = Device()
    first = enroll(client, student_tokens, device).json()
    assert confirm(client, proctor_tokens, first["code"]).status_code == 200
    # The template was captured again on the device: nobody verified the new one in person.
    second = enroll(client, student_tokens, device).json()
    items = client.get(ENROLLMENTS, headers=bearer(student_tokens)).json()["items"]
    assert [(item["id"], item["status"]) for item in items] == [(second["id"], "PENDING")]


def test_local_match_is_confirmed_by_the_device_signature(
    client, student_tokens, teacher_tokens, proctor_tokens, local_profile, session_factory
):
    device = Device()
    code = enroll(client, student_tokens, device).json()["code"]
    enrollment_id = confirm(client, proctor_tokens, code).json()["id"]
    sid = identity_session(client, teacher_tokens, student_tokens)
    student = bearer(student_tokens)
    base = f"/api/v1/sessions/{sid}/identity-local"
    # The exam cannot start while identity is not confirmed.
    blocked = client.post(f"/api/v1/sessions/{sid}/start", headers=student)
    assert blocked.status_code == 409 and error_code(blocked) == "IDENTITY_CHECK_REQUIRED"

    issued = client.post(f"{base}/challenge", headers=student).json()
    assert [item["id"] for item in issued["enrollments"]] == [enrollment_id]
    challenge = issued["challenge"]
    body = {
        "enrollment_id": enrollment_id,
        "challenge": challenge,
        "signature": device.sign(challenge),
    }
    # Nothing but the three fields is accepted: no image, no similarity, no face features.
    for extra in ({"similarity": 0.91}, {"frame": "base64"}, {"decision": "MATCH"}):
        assert client.post(base, headers=student, json={**body, **extra}).status_code == 422
    # Another device cannot answer for the enrolled one.
    forged = client.post(
        base, headers=student, json={**body, "signature": Device().sign(challenge)}
    )
    assert forged.status_code == 422 and error_code(forged) == "DEVICE_SIGNATURE_INVALID"
    tampered = client.post(base, headers=student, json={**body, "challenge": challenge + "x"})
    assert tampered.status_code == 422 and error_code(tampered) == "IDENTITY_CHALLENGE_INVALID"

    accepted = client.post(base, headers=student, json=body)
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["status"] == "READY"
    assert accepted.json()["identity_decision"] == "MATCH"
    assert accepted.json()["processing_profile"] == "LOCAL_ONLY"
    # The step is over: the same answer cannot be replayed.
    replay = client.post(base, headers=student, json=body)
    assert replay.status_code == 409 and error_code(replay) == "SESSION_STATE_INVALID"
    assert client.post(f"/api/v1/sessions/{sid}/start", headers=student).status_code == 200

    async def stored():
        async with session_factory() as db:
            rows = (await db.scalars(select(LocalIdentityConfirmation))).all()
            return [(row.method, row.enrollment_id, row.confirmed_by) for row in rows]

    assert run(stored()) == [("LOCAL_DEVICE", enrollment_id, None)]
    seen = client.get(base, headers=bearer(proctor_tokens)).json()
    assert [item["method"] for item in seen] == ["LOCAL_DEVICE"]


def test_expired_or_unconfirmed_enrollment_does_not_open_the_exam(
    client, student_tokens, teacher_tokens, proctor_tokens, local_profile, session_factory
):
    device = Device()
    pending = enroll(client, student_tokens, device).json()
    sid = identity_session(client, teacher_tokens, student_tokens)
    student = bearer(student_tokens)
    base = f"/api/v1/sessions/{sid}/identity-local"
    issued = client.post(f"{base}/challenge", headers=student).json()
    assert issued["enrollments"] == []
    body = {
        "enrollment_id": pending["id"],
        "challenge": issued["challenge"],
        "signature": device.sign(issued["challenge"]),
    }
    refused = client.post(base, headers=student, json=body)
    assert refused.status_code == 409 and error_code(refused) == "DEVICE_NOT_ENROLLED"
    assert confirm(client, proctor_tokens, pending["code"]).status_code == 200

    async def expire():
        async with session_factory() as db:
            row = await db.scalar(select(DeviceEnrollment))
            row.expires_at = utc_now() - timedelta(seconds=1)
            await db.commit()

    run(expire())
    expired = client.post(base, headers=student, json=body)
    assert expired.status_code == 409 and error_code(expired) == "DEVICE_NOT_ENROLLED"
    assert client.post(f"{base}/challenge", headers=student).json()["enrollments"] == []


def test_staff_confirms_identity_in_person_when_there_is_no_trusted_template(
    client, student_tokens, teacher_tokens, proctor_tokens, local_profile, session_factory
):
    sid = identity_session(client, teacher_tokens, student_tokens)
    path = f"/api/v1/sessions/{sid}/identity-local/in-person"
    # The monitor tells the staff member which attempts wait for an in-person check.
    exam_id = client.get(f"/api/v1/sessions/{sid}", headers=bearer(student_tokens)).json()[
        "exam_id"
    ]
    rows = client.get(f"/api/v1/exams/{exam_id}/sessions", headers=bearer(proctor_tokens)).json()
    assert [(row["id"], row["status"], row["processing_profile"]) for row in rows] == [
        (sid, "IDENTITY_CHECK", "LOCAL_ONLY")
    ]
    # The student cannot confirm themselves, and the confirmation must be explicit.
    assert client.post(path, headers=bearer(student_tokens), json={}).status_code == 403
    for body in ({}, {"document_checked": False}, {"document_checked": True, "photo": "x"}):
        assert client.post(path, headers=bearer(proctor_tokens), json=body).status_code == 422
    confirmed = client.post(path, headers=bearer(proctor_tokens), json={"document_checked": True})
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["status"] == "READY"
    status = client.get(
        f"/api/v1/me/sessions/{sid}/identity-status", headers=bearer(student_tokens)
    ).json()
    assert status["session_status"] == "READY"

    async def stored():
        async with session_factory() as db:
            row = await db.scalar(select(LocalIdentityConfirmation))
            actions = (
                await db.scalars(
                    select(AuditLog.action).where(AuditLog.action.like("identity.confirmed%"))
                )
            ).all()
            return (row.method, row.enrollment_id, row.confirmed_by), list(actions)

    assert run(stored()) == (("IN_PERSON", None, "proctor-a"), ["identity.confirmed_in_person"])


def test_local_identity_is_refused_for_a_server_assisted_attempt(
    client, student_tokens, teacher_tokens, proctor_tokens, face_engine, storage
):
    exam = create_published_exam(
        client, teacher_tokens, with_essay=False, requires_identity_check=True
    )
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    started = start_session(client, student_tokens, assignment)
    base = f"/api/v1/sessions/{started['session_id']}/identity-local"
    challenge = client.post(f"{base}/challenge", headers=bearer(student_tokens))
    assert challenge.status_code == 409 and error_code(challenge) == "POLICY_CONFLICT"
    in_person = client.post(
        f"{base}/in-person", headers=bearer(proctor_tokens), json={"document_checked": True}
    )
    assert in_person.status_code == 409 and error_code(in_person) == "POLICY_CONFLICT"
