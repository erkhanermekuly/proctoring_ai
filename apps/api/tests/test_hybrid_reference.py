"""HYB-03 (ADR-013): the face reference registered in person by a teacher or administrator.

The approved reference comes from the database; when there is none, staff register it once.
Only the encrypted template is kept, nobody receives the reference, and registration by itself
does not admit the student.
"""

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.face_engine import open_embedding
from app.models import AuditLog, FaceReference, User
from tests.conftest import bearer
from tests.helpers_proctoring import run
from tests.test_hybrid_identity import (  # noqa: F401 - fixtures
    API,
    add_reference,
    challenge,
    frame,
    media_off,
    pad,
    pending,
    verify,
)
from tests.test_processing_policy import error_code


def register(client, tokens, sid, body=None, content_type="image/jpeg", **headers):
    return client.put(
        f"{API}/sessions/{sid}/identity-hybrid/reference",
        headers={
            **bearer(tokens),
            "Content-Type": content_type,
            "X-Document-Checked": "true",
            "X-Face-Consent": get_settings().face_consent_version,
            **headers,
        },
        content=frame() if body is None else body,
    )


def status(client, tokens, sid):
    return client.get(f"{API}/sessions/{sid}/identity-hybrid/reference", headers=bearer(tokens))


def references(session_factory):
    async def load():
        async with session_factory() as db:
            return list(
                await db.scalars(
                    select(FaceReference)
                    .where(FaceReference.user_id == "student-a")
                    .order_by(FaceReference.created_at)
                )
            )

    return run(load())


@pytest.mark.parametrize("role", ["teacher_tokens", "admin_tokens"])
def test_teacher_or_administrator_registers_once_and_the_check_then_uses_it(
    client,
    request,
    student_tokens,
    pending,  # noqa: F811
    pad,  # noqa: F811
    face_engine,
    storage,
    session_factory,
    role,
):
    staff = request.getfixturevalue(role)
    objects = dict(storage.objects)
    before = status(client, staff, pending)
    assert before.status_code == 200 and before.json()["approved"] is False
    assert challenge(client, student_tokens, pending).status_code == 409

    done = register(client, staff, pending)
    assert done.status_code == 200, done.text
    assert set(done.json()) == {"approved", "registered_at", "consent_version"}
    assert done.json()["approved"] is True
    (row,) = references(session_factory)
    assert (row.source, row.status, row.object_key) == ("IN_PERSON", "ACTIVE", None)
    assert open_embedding(row.embedding_encrypted) is not None
    assert storage.objects == objects, "the photo must not be stored"

    # Registration does not admit; the 1:1 check with the reference from the database does.
    early = client.post(f"{API}/sessions/{pending}/start", headers=bearer(student_tokens))
    assert early.status_code == 409
    token = challenge(client, student_tokens, pending).json()["challenge"]
    result = verify(client, student_tokens, pending, token, frame())
    assert result.json()["outcome"] == "VERIFIED"

    async def audit():
        async with session_factory() as db:
            return await db.scalar(
                select(AuditLog).where(AuditLog.action == "identity.reference_registered")
            )

    entry = run(audit())
    assert entry.object_id == "student-a" and entry.new_values["document_checked"] is True


def test_confirmed_reference_cannot_be_replaced_until_an_administrator_resets_it(
    client,
    teacher_tokens,
    admin_tokens,
    pending,  # noqa: F811
    face_engine,
    session_factory,
):
    assert register(client, teacher_tokens, pending).status_code == 200
    calls = face_engine.calls
    for tokens in (teacher_tokens, admin_tokens):
        again = register(client, tokens, pending, frame("mallory"))
        assert again.status_code == 409 and error_code(again) == "FACE_ALREADY_ENROLLED"
    assert face_engine.calls == calls and len(references(session_factory)) == 1
    reset = client.post(f"{API}/admin/users/student-a/face-reset", headers=bearer(admin_tokens))
    assert reset.status_code == 200, reset.text
    (row,) = references(session_factory)
    assert row.status == "REVOKED" and row.embedding_encrypted is None
    assert status(client, teacher_tokens, pending).json()["approved"] is False
    assert register(client, teacher_tokens, pending).status_code == 200


def test_self_captured_reference_is_replaced_and_its_photo_removed(
    client,
    teacher_tokens,
    pending,  # noqa: F811
    storage,
    session_factory,
):
    add_reference(session_factory, source=None)
    key = references(session_factory)[0].object_key
    storage.objects[key] = (b"photo", "image/jpeg")
    assert status(client, teacher_tokens, pending).json()["approved"] is False
    assert register(client, teacher_tokens, pending).status_code == 200
    old = next(row for row in references(session_factory) if row.object_key == key)
    assert old.status == "REVOKED" and old.embedding_encrypted is None
    assert old.revoked_by == "teacher-a" and key not in storage.objects


def test_who_may_register(
    client,
    student_tokens,
    proctor_tokens,
    other_teacher_tokens,
    pending,  # noqa: F811
    face_engine,
    session_factory,
):
    # The student and the proctor have no right; a teacher of another exam does not see it.
    for tokens, code in ((student_tokens, 403), (proctor_tokens, 403), (other_teacher_tokens, 404)):
        assert register(client, tokens, pending).status_code == code
        assert status(client, tokens, pending).status_code == code
    assert face_engine.calls == 0 and references(session_factory) == []


def test_teacher_still_cannot_read_biometrics_or_confirm_admission(
    client,
    teacher_tokens,
    pending,  # noqa: F811
):
    head = bearer(teacher_tokens)
    base = f"{API}/sessions/{pending}"
    assert client.get(f"{base}/identity-hybrid", headers=head).status_code == 403
    confirm = client.post(
        f"{base}/identity-hybrid/in-person", headers=head, json={"document_checked": True}
    )
    assert confirm.status_code == 403
    url = client.post(f"{base}/identity-reference/download-url", headers=head)
    assert url.status_code == 403


def test_registering_yourself_is_forbidden(
    client,
    student_tokens,
    pending,  # noqa: F811
    session_factory,
):
    async def make_administrator():
        from app.models import Role

        async with session_factory() as db:
            from sqlalchemy.orm import selectinload

            user = await db.scalar(
                select(User).options(selectinload(User.roles)).where(User.id == "student-a")
            )
            role = await db.scalar(
                select(Role).where(
                    Role.code == "ADMINISTRATOR", Role.organization_id == user.organization_id
                )
            )
            user.roles = [*user.roles, role]
            await db.commit()

    run(make_administrator())
    refused = register(client, student_tokens, pending)
    assert refused.status_code == 403 and error_code(refused) == "SELF_CONFIRMATION_FORBIDDEN"


@pytest.mark.parametrize(
    ("kwargs", "code", "error"),
    [
        ({"X-Document-Checked": ""}, 422, "DOCUMENT_CHECK_REQUIRED"),
        ({"X-Face-Consent": ""}, 422, "FACE_CONSENT_REQUIRED"),
        ({"X-Face-Consent": "old"}, 422, "FACE_CONSENT_REQUIRED"),
        ({"content_type": "image/webp"}, 415, "IDENTITY_CAPTURE_FORMAT"),
        ({"body": b"\xff\xd8\xff" + b"0" * (2 * 1024 * 1024)}, 413, "IDENTITY_CAPTURE_TOO_LARGE"),
        ({"body": b"\xff\xd8\xff\xe0" + b"0" * 64}, 422, "FACE_NOT_FOUND"),
        ({"body": b"\xff\xd8\xff\xe0MULTI" + b"0" * 64}, 422, "FACE_MULTIPLE"),
    ],
)
def test_refusals_register_nothing(
    client,
    teacher_tokens,
    pending,  # noqa: F811
    session_factory,
    kwargs,
    code,
    error,
):
    refused = register(client, teacher_tokens, pending, **kwargs)
    assert refused.status_code == code and error_code(refused) == error
    assert references(session_factory) == []


def test_closed_after_admission_and_on_a_local_only_origin(
    client,
    teacher_tokens,
    proctor_tokens,
    pending,  # noqa: F811
    session_factory,
    monkeypatch,
):
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")
    refused = register(client, teacher_tokens, pending)
    assert refused.status_code == 403 and error_code(refused) == "MEDIA_DISABLED"
    monkeypatch.setattr(get_settings(), "processing_profile", "SERVER_ASSISTED")
    confirmed = client.post(
        f"{API}/sessions/{pending}/identity-hybrid/in-person",
        headers=bearer(proctor_tokens),
        json={"document_checked": True},
    )
    assert confirmed.status_code == 200
    late = register(client, teacher_tokens, pending)
    assert late.status_code == 409 and error_code(late) == "SESSION_STATE_INVALID"
    assert references(session_factory) == []
