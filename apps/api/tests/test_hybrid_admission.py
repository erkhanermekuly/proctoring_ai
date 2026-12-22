"""HYB-11: the life of a HYBRID_IDENTITY admission, from the decision to START (criterion H11).

The regression list of the plan that was not covered elsewhere: an expired admission, START and
verify racing with each other and with a staff member, a reference revoked during the check, the
isolation of organizations on every route of the check, the pause and the rollback of the origin.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest
from sqlalchemy import select

from app.config import get_settings
from app.face_pad import PadResult, get_pad_engine
from app.main import app
from app.models import (
    AuditLog,
    ExamSession,
    FaceReference,
    LocalIdentityConfirmation,
    Permission,
    Role,
    User,
)
from app.processing_policy import HYBRID_IDENTITY, LOCAL_ONLY
from app.timeutils import utc_now
from tests.conftest import IS_MYSQL, bearer, login
from tests.helpers_proctoring import run
from tests.test_hybrid_identity import (  # noqa: F401 — fixtures
    API,
    FakePad,
    add_reference,
    attempt_rows,
    challenge,
    count,
    frame,
    media_off,
    pad,
    pending,
    verify,
)
from tests.test_hybrid_policy import SETTINGS_URL
from tests.test_processing_policy import error_code


def start(client, tokens, sid):
    return client.post(f"{API}/sessions/{sid}/start", headers=bearer(tokens))


def in_person(client, tokens, sid):
    return client.post(
        f"{API}/sessions/{sid}/identity-hybrid/in-person",
        headers=bearer(tokens),
        json={"document_checked": True},
    )


def state(client, tokens, sid):
    return client.get(f"{API}/me/sessions/{sid}/identity-status", headers=bearer(tokens)).json()


def admitted(client, student_tokens, sid):
    token = challenge(client, student_tokens, sid).json()["challenge"]
    result = verify(client, student_tokens, sid, token, frame())
    assert (result.json()["outcome"], result.json()["status"]) == ("VERIFIED", "READY")
    return token


def age(session_factory, sid, **ago):
    async def move():
        async with session_factory() as db:
            rows = select(LocalIdentityConfirmation)
            if sid is not None:
                rows = rows.where(LocalIdentityConfirmation.session_id == sid)
            for row in await db.scalars(rows):
                row.created_at = utc_now() - timedelta(**ago)
            await db.commit()

    run(move())


def revoke(session_factory):
    async def change():
        async with session_factory() as db:
            for row in await db.scalars(select(FaceReference)):
                row.status = "REVOKED"
            await db.commit()

    run(change())


def add_foreign_staff(session_factory):
    """A staff member of another organization with every permission the platform knows."""

    async def create():
        async with session_factory() as db:
            db.add(
                User(
                    id="staff-b",
                    organization_id="org-b",
                    email="staff-b@example.edu",
                    full_name="Other Staff",
                    password_hash=(await db.get(User, "student-b")).password_hash,
                    roles=[
                        Role(
                            id="role-staff-b",
                            organization_id="org-b",
                            code="ADMINISTRATOR",
                            name="Administrator",
                            permissions=list(await db.scalars(select(Permission))),
                        )
                    ],
                )
            )
            await db.commit()

    run(create())


class DuringTheCheck(FakePad):
    """Runs ``action`` while the model works: no transaction of the check is open then."""

    def __init__(self, action) -> None:
        super().__init__()
        self.action = action

    def assess(self, image: bytes) -> PadResult:
        self.action()
        return super().assess(image)


def test_an_expired_admission_returns_to_the_identity_step(
    client,
    student_tokens,
    pending,  # noqa: F811
    pad,  # noqa: F811
    session_factory,
):
    add_reference(session_factory)
    used = admitted(client, student_tokens, pending)
    age(session_factory, pending, minutes=get_settings().hybrid_admission_minutes, seconds=1)
    refused = start(client, student_tokens, pending)
    assert refused.status_code == 409 and error_code(refused) == "IDENTITY_CHECK_REQUIRED"
    assert refused.json()["detail"]["reason"] == "ADMISSION_EXPIRED"
    # The expired record neither admits nor counts as a confirmed identity.
    now = state(client, student_tokens, pending)
    assert (now["session_status"], now["confirmation_method"]) == ("IDENTITY_CHECK", None)
    assert not any(row.admitted_session_id for row in attempt_rows(session_factory, pending))
    assert start(client, student_tokens, pending).status_code == 409
    # The spent challenge does not bring the admission back.
    replay = verify(client, student_tokens, pending, used, frame())
    assert replay.json()["status"] == "IDENTITY_CHECK"
    # A new decision admits again; the limit of probes is not reset.
    admitted(client, student_tokens, pending)
    assert start(client, student_tokens, pending).status_code == 200
    assert len(attempt_rows(session_factory, pending)) == 2

    async def audit():
        async with session_factory() as db:
            return await db.scalar(
                select(AuditLog).where(AuditLog.action == "identity.admission_expired")
            )

    assert run(audit()).old_values["method"] == "SERVER_1TO1"


def test_an_expired_staff_admission_is_given_again_by_the_staff(
    client,
    student_tokens,
    proctor_tokens,
    pending,  # noqa: F811
    session_factory,
):
    assert in_person(client, proctor_tokens, pending).status_code == 200
    age(session_factory, pending, hours=5)
    assert start(client, student_tokens, pending).status_code == 409
    assert in_person(client, proctor_tokens, pending).status_code == 200
    started = start(client, student_tokens, pending)
    assert started.status_code == 200
    # Once started, the age of the admission no longer matters: a repeated START is a retry.
    age(session_factory, pending, hours=5)
    again = start(client, student_tokens, pending)
    assert again.status_code == 200
    assert again.json()["server_deadline"] == started.json()["server_deadline"]


def test_start_during_the_check_waits_for_the_decision(
    client,
    student_tokens,
    pending,  # noqa: F811
    session_factory,
):
    add_reference(session_factory)
    seen = []
    engine = DuringTheCheck(lambda: seen.append(start(client, student_tokens, pending)))
    app.dependency_overrides[get_pad_engine] = lambda: engine
    admitted(client, student_tokens, pending)
    assert [(item.status_code, error_code(item)) for item in seen] == [
        (409, "IDENTITY_CHECK_REQUIRED")
    ]
    assert start(client, student_tokens, pending).status_code == 200


def test_a_late_check_does_not_touch_an_attempt_that_has_started(
    client,
    student_tokens,
    proctor_tokens,
    pending,  # noqa: F811
    session_factory,
):
    """A staff member admits and the student starts while the model still works."""
    add_reference(session_factory)

    def confirm_and_start():
        assert in_person(client, proctor_tokens, pending).status_code == 200
        assert start(client, student_tokens, pending).status_code == 200

    engine = DuringTheCheck(confirm_and_start)
    app.dependency_overrides[get_pad_engine] = lambda: engine
    spare = challenge(client, student_tokens, pending).json()["challenge"]
    token = challenge(client, student_tokens, pending).json()["challenge"]
    late = verify(client, student_tokens, pending, token, frame())
    assert late.status_code == 200, late.text
    assert (late.json()["status"], late.json()["receipt_id"]) == ("IN_PROGRESS", None)
    assert count(session_factory, LocalIdentityConfirmation, pending) == 1
    # A challenge issued before admission takes no probe afterwards.
    closed = verify(client, student_tokens, pending, spare, frame())
    assert closed.status_code == 409 and error_code(closed) == "SESSION_STATE_INVALID"
    assert engine.calls == 1


def test_a_reference_revoked_during_the_check_does_not_admit(
    client,
    student_tokens,
    proctor_tokens,
    pending,  # noqa: F811
    session_factory,
):
    add_reference(session_factory)
    engine = DuringTheCheck(lambda: revoke(session_factory))
    app.dependency_overrides[get_pad_engine] = lambda: engine
    token = challenge(client, student_tokens, pending).json()["challenge"]
    result = verify(client, student_tokens, pending, token, frame())
    assert (result.json()["outcome"], result.json()["status"]) == ("UNAVAILABLE", "IDENTITY_CHECK")
    assert attempt_rows(session_factory, pending)[0].reason == "REFERENCE_REVOKED"
    assert count(session_factory, LocalIdentityConfirmation, pending) == 0
    # No probe is taken against a revoked reference; the staff member remains.
    refused = challenge(client, student_tokens, pending)
    assert refused.json()["detail"]["reason"] == "NO_APPROVED_REFERENCE"
    assert in_person(client, proctor_tokens, pending).status_code == 200


@pytest.mark.skipif(not IS_MYSQL, reason="needs row locks (MySQL 8)")
def test_parallel_requests_give_one_admission_and_one_start(
    client,
    student_tokens,
    proctor_tokens,
    pending,  # noqa: F811
    pad,  # noqa: F811
    session_factory,
):
    add_reference(session_factory)
    tokens = [challenge(client, student_tokens, pending).json()["challenge"] for _ in range(3)]
    calls = [
        *(lambda t=token: verify(client, student_tokens, pending, t, frame()) for token in tokens),
        *(lambda: in_person(client, proctor_tokens, pending) for _ in range(3)),
        *(lambda: start(client, student_tokens, pending) for _ in range(6)),
    ]
    with ThreadPoolExecutor(len(calls)) as pool:
        answers = [item.result() for item in [pool.submit(call) for call in calls]]
    assert {item.status_code for item in answers} <= {200, 409}, [item.text for item in answers]
    assert count(session_factory, LocalIdentityConfirmation, pending) == 1
    with ThreadPoolExecutor(6) as pool:
        starts = list(pool.map(lambda _: start(client, student_tokens, pending), range(6)))
    assert {item.status_code for item in starts} == {200}
    assert len({item.json()["server_deadline"] for item in starts}) == 1


def test_another_organization_reaches_no_route_of_the_check(
    client,
    student_tokens,
    pending,  # noqa: F811
    pad,  # noqa: F811
    session_factory,
):
    add_reference(session_factory)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    base = f"{API}/sessions/{pending}/identity-hybrid"
    add_foreign_staff(session_factory)
    for email in ("student@example.edu", "staff-b@example.edu"):
        tokens = login(client, email, "university-b")
        headers = bearer(tokens)
        answers = [
            client.get(base, headers=headers),
            client.get(f"{base}/reference", headers=headers),
            client.post(f"{base}/challenge", headers=headers),
            client.post(f"{base}/in-person", headers=headers, json={"document_checked": True}),
            client.post(f"{base}/recheck", headers=headers, json={"document_checked": True}),
            verify(client, tokens, pending, token, frame()),
            start(client, tokens, pending),
        ]
        # 403: the role has no such permission at all. With it, the attempt is not found.
        assert {item.status_code for item in answers} <= {403, 404}, email
        assert 404 in {item.status_code for item in answers}, email
    assert pad.calls == 0
    assert attempt_rows(session_factory, pending)[0].used_at is None


def test_a_pause_lets_an_open_attempt_be_admitted_and_started(
    client,
    admin_tokens,
    student_tokens,
    pending,  # noqa: F811
    pad,  # noqa: F811
    session_factory,
):
    add_reference(session_factory)
    admin = bearer(admin_tokens)
    current = client.get(SETTINGS_URL, headers=admin).json()
    current["values"]["processing"] = {"profile": HYBRID_IDENTITY, "paused": True}
    body = {"revision": current["revision"], "values": current["values"]}
    assert client.put(SETTINGS_URL, headers=admin, json=body).status_code == 200
    admitted(client, student_tokens, pending)
    started = start(client, student_tokens, pending)
    assert started.status_code == 200
    assert started.json()["processing_profile"] == HYBRID_IDENTITY


def test_rollback_to_a_local_only_origin_closes_the_check_and_keeps_the_attempt(
    client,
    monkeypatch,
    student_tokens,
    proctor_tokens,
    pending,  # noqa: F811
    pad,  # noqa: F811
    session_factory,
):
    """The way back is a stricter origin, never SERVER_ASSISTED: answers go on, media do not."""
    add_reference(session_factory)
    token = challenge(client, student_tokens, pending).json()["challenge"]
    monkeypatch.setattr(get_settings(), "processing_profile", LOCAL_ONLY)
    refused = verify(client, student_tokens, pending, token, frame())
    assert refused.status_code == 403 and error_code(refused) == "MEDIA_DISABLED"
    assert pad.calls == 0
    assert in_person(client, proctor_tokens, pending).status_code == 200
    assert start(client, student_tokens, pending).status_code == 200
    submitted = client.post(f"{API}/sessions/{pending}/submit", headers=bearer(student_tokens))
    assert submitted.status_code == 200, submitted.text

    async def profile():
        async with session_factory() as db:
            return (await db.get(ExamSession, pending)).processing_profile

    assert run(profile()) == HYBRID_IDENTITY
