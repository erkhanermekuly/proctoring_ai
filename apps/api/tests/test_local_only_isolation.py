"""Old data and new sessions stay apart (plan P0-03).

Acceptance: an old client, a direct API request, a change of role and a new login do not open
media of a LOCAL_ONLY attempt; historical records are kept under the retention policy in force
and are not deleted when the profile changes.
"""

import pytest
from sqlalchemy import func, select

from app.config import get_settings
from app.evidence_retention import (
    purge_expired_evidence,
    purge_expired_identity_checks,
    purge_stale_pending_evidence,
    purge_stale_pending_face_references,
    purge_stale_pending_identity,
)
from app.models import EvidenceArtifact, ExamSession, Role, UserRole
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam
from tests.helpers_proctoring import (
    WEBM_HEADER,
    add_staff,
    ai_event,
    create_clip,
    post_events,
    run,
    running_session,
    upload_clip,
)
from tests.test_processing_policy import choose_profile, enroll_mfa, error_code

API = "/api/v1"
JPEG = b"\xff\xd8\xff\xe0" + b"synthetic frame"


@pytest.fixture
def media_off(monkeypatch):
    """Recording and Live View are switched off: the organization may choose LOCAL_ONLY."""
    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)


def local_attempt(client, admin_tokens, teacher_tokens, student_tokens, session_factory):  # noqa: ANN001, ANN201
    """An attempt frozen as LOCAL_ONLY; afterwards the organization returns to SERVER_ASSISTED."""
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
    enroll_mfa(session_factory)
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    created = client.post(
        f"{API}/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment}
    )
    assert created.status_code == 201, created.text
    assert created.json()["processing_profile"] == "LOCAL_ONLY"
    assert choose_profile(client, admin_tokens, "SERVER_ASSISTED").status_code == 200
    return exam["exam_id"], created.json()["id"]


def media_requests(sid: str) -> list[tuple[str, str, dict]]:
    """Well-formed requests to every media route of an attempt: what an old client would send."""
    image = {"content": JPEG, "headers": {"Content-Type": "image/jpeg"}}
    signal = {"json": {"viewer_id": "viewer-1", "type": "offer", "sdp": "v=0"}}
    return [
        ("PUT", f"/sessions/{sid}/identity-check", image),
        ("POST", f"/sessions/{sid}/identity-probe", image),
        ("POST", f"/sessions/{sid}/identity-checks/any/download-url", {}),
        ("POST", f"/sessions/{sid}/identity-reference/download-url", {}),
        ("PUT", f"/sessions/{sid}/evidence/any/content", {"content": WEBM_HEADER + b"clip"}),
        ("POST", f"/sessions/{sid}/evidence/any/download-url", {}),
        ("POST", f"/sessions/{sid}/live/signal", signal),
        ("POST", f"/me/sessions/{sid}/live/signal", signal),
        ("PUT", f"/sessions/{sid}/answers/any/file", image),
    ]


def opened(client, tokens, sid: str) -> list[tuple[str, str, int]]:  # noqa: ANN001
    """Media requests that were not refused (a 2xx answer would mean media is open)."""
    result = []
    for method, path, extra in media_requests(sid):
        headers = {**bearer(tokens), **extra.get("headers", {})}
        response = client.request(
            method,
            API + path,
            headers=headers,
            content=extra.get("content"),
            json=extra.get("json"),
        )
        if response.status_code < 400:
            result.append((method, path, response.status_code))
    clip = create_clip(client, tokens, sid, key="old-client-clip", triggers=["1"])
    if clip.status_code < 400:
        result.append(("POST", f"/sessions/{sid}/evidence", clip.status_code))
    return result


def test_role_change_and_new_login_do_not_open_media_of_a_local_attempt(
    client, admin_tokens, teacher_tokens, student_tokens, proctor_tokens, media_off, session_factory
):
    exam_id, sid = local_attempt(
        client, admin_tokens, teacher_tokens, student_tokens, session_factory
    )
    add_staff(client, teacher_tokens, exam_id, "proctor-a", "PROCTOR")

    # The student (an old tab keeps sending), the exam owner, a proctor and an administrator.
    for name, tokens in (
        ("student", student_tokens),
        ("teacher", teacher_tokens),
        ("proctor", proctor_tokens),
        ("admin", admin_tokens),
    ):
        assert opened(client, tokens, sid) == [], name
    # The routes whose only obstacle is the frozen profile answer MEDIA_DISABLED.
    for tokens, method, path in (
        (student_tokens, "PUT", f"/sessions/{sid}/identity-check"),
        (student_tokens, "POST", f"/sessions/{sid}/identity-probe"),
        (proctor_tokens, "POST", f"/sessions/{sid}/identity-reference/download-url"),
        (proctor_tokens, "POST", f"/sessions/{sid}/evidence/any/download-url"),
    ):
        refused = client.request(
            method,
            API + path,
            headers={**bearer(tokens), "Content-Type": "image/jpeg"},
            content=JPEG,
        )
        assert refused.status_code == 403 and error_code(refused) == "MEDIA_DISABLED", path

    # Role change: the student and a teacher who had no access to the exam get every role.
    async def promote(*user_ids: str) -> None:
        async with session_factory() as db:
            roles = list(await db.scalars(select(Role).where(Role.organization_id == "org-a")))
            for user_id in user_ids:
                held = set(
                    await db.scalars(select(UserRole.role_id).where(UserRole.user_id == user_id))
                )
                for role in roles:
                    if role.id not in held:
                        db.add(UserRole(user_id=user_id, role_id=role.id, assigned_by="admin-a"))
            await db.commit()

    run(promote("student-a", "teacher-a2"))
    # The student's open tab keeps its token: the new roles apply at once and open nothing.
    me = client.get(f"{API}/auth/me", headers=bearer(student_tokens)).json()
    assert {"identity.review", "sessions.self"} <= set(me["permissions"])
    assert opened(client, student_tokens, sid) == []
    # A new login with the new roles, and a new login of the proctor: the same answer.
    for email in ("teacher-a2@example.edu", "proctor-a@example.edu"):
        fresh = login(client, email)
        assert opened(client, fresh, sid) == [], email
        refused = client.post(
            f"{API}/sessions/{sid}/evidence/any/download-url", headers=bearer(fresh)
        )
        assert refused.status_code == 403 and error_code(refused) == "MEDIA_DISABLED", email

    # The attempt itself is unchanged: still LOCAL_ONLY, whatever the organization says now.
    detail = client.get(f"{API}/sessions/{sid}", headers=bearer(student_tokens)).json()
    assert detail["processing_profile"] == "LOCAL_ONLY"


def test_switching_the_profile_keeps_historical_records(
    client,
    admin_tokens,
    teacher_tokens,
    student_tokens,
    media_off,
    session_factory,
    storage,
    monkeypatch,
):
    # A server-assisted attempt with a stored clip: the history before the pilot.
    info = running_session(client, teacher_tokens, student_tokens)
    old_sid = info["session_id"]
    post_events(client, student_tokens, old_sid, ai_event(1, "PHONE_DETECTED"))
    body = WEBM_HEADER + b"historical clip"
    created = create_clip(
        client, student_tokens, old_sid, key="history-clip-0001", triggers=["1"], body=body
    )
    assert created.status_code == 201, created.text
    evidence_id = created.json()["id"]
    assert upload_clip(client, student_tokens, old_sid, evidence_id, body).status_code == 204
    client.post(f"{API}/sessions/{old_sid}/submit", headers=bearer(student_tokens))
    stored = dict(storage.objects)
    assert len(stored) == 1

    async def snapshot() -> tuple[int, str | None, str | None]:
        async with session_factory() as db:
            artifacts = await db.scalar(select(func.count()).select_from(EvidenceArtifact))
            artifact = await db.get(EvidenceArtifact, evidence_id)
            session = await db.get(ExamSession, old_sid)
            return int(artifacts or 0), artifact.status, session.processing_profile

    before = run(snapshot())

    # The organization moves to LOCAL_ONLY and the maintenance worker runs its retention tasks.
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200

    async def retention() -> list[int]:
        removed = []
        for task in (
            purge_expired_evidence,
            purge_stale_pending_evidence,
            purge_expired_identity_checks,
            purge_stale_pending_identity,
            purge_stale_pending_face_references,
        ):
            async with session_factory() as db:
                removed.append(await task(db, storage))
        return removed

    assert run(retention()) == [0, 0, 0, 0, 0]
    assert run(snapshot()) == before
    assert storage.objects == stored
    # The old attempt keeps the profile it was created with and is not converted.
    assert before[2] in {None, "SERVER_ASSISTED"}
    listed = client.get(f"{API}/sessions/{old_sid}/evidence", headers=bearer(teacher_tokens))
    assert listed.status_code == 200 and [item["id"] for item in listed.json()] == [evidence_id]

    # On a LOCAL_ONLY origin the record stays in the storage but is not served.
    monkeypatch.setattr(get_settings(), "processing_profile", "LOCAL_ONLY")
    refused = client.post(
        f"{API}/sessions/{old_sid}/evidence/{evidence_id}/download-url",
        headers=bearer(teacher_tokens),
    )
    assert refused.status_code == 403 and error_code(refused) == "MEDIA_DISABLED"
    assert run(retention()) == [0, 0, 0, 0, 0]
    assert run(snapshot()) == before
    assert storage.objects == stored


def test_old_media_is_not_imported_into_a_local_attempt(
    client, admin_tokens, teacher_tokens, student_tokens, media_off, session_factory, storage
):
    """A new LOCAL_ONLY attempt starts without any media of earlier attempts of the student."""
    info = running_session(client, teacher_tokens, student_tokens)
    post_events(client, student_tokens, info["session_id"], ai_event(1, "PHONE_DETECTED"))
    body = WEBM_HEADER + b"earlier clip"
    clip = create_clip(
        client, student_tokens, info["session_id"], key="earlier-clip-01", triggers=["1"], body=body
    )
    assert (
        upload_clip(client, student_tokens, info["session_id"], clip.json()["id"], body).status_code
        == 204
    )
    client.post(f"{API}/sessions/{info['session_id']}/submit", headers=bearer(student_tokens))

    _, sid = local_attempt(client, admin_tokens, teacher_tokens, student_tokens, session_factory)

    async def linked() -> int:
        async with session_factory() as db:
            return int(
                await db.scalar(
                    select(func.count())
                    .select_from(EvidenceArtifact)
                    .where(EvidenceArtifact.session_id == sid)
                )
                or 0
            )

    assert run(linked()) == 0
    assert not any(sid in key for key in storage.objects)
    listed = client.get(f"{API}/sessions/{sid}/evidence", headers=bearer(teacher_tokens))
    assert listed.status_code == 403 or listed.json() == []
