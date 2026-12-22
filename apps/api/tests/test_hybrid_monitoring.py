"""HYB-05 (ADR-013), criterion H05: how A05/A06/A11, the monitor, the review and the report show
the identity source and the media state in the three profiles; the repeated document check;
decisions and appeals stay human; other people's attempts are not available.
"""

from datetime import datetime, timedelta
from typing import get_args

import pytest
from sqlalchemy import func, select, update

from app.identity_sources import ADMISSION_SOURCES, IdentitySource, identity_summaries
from app.models import (
    AuditLog,
    Exam,
    ExamSession,
    HybridIdentityAttempt,
    IdentityCheck,
    LocalIdentityConfirmation,
    ProctoringEvent,
    SessionRisk,
)
from app.studies.observations import evidence_state, sequence_gaps, timeline
from app.timeutils import utc_now
from tests.conftest import bearer, login
from tests.helpers import event
from tests.helpers_local import begin, local_event, local_organization
from tests.helpers_proctoring import count_statements, post_events, review, run, running_session
from tests.test_hybrid_identity import add_reference, challenge, frame, pad, verify  # noqa: F401
from tests.test_hybrid_policy import hybrid_attempt, media_off  # noqa: F401
from tests.test_processing_policy import error_code
from tests.test_proctoring_identity import capture
from tests.test_proctoring_identity import review as review_photo
from tests.test_study_agents import studies  # noqa: F401

API = "/api/v1"
SECRETS = ("payload", "object_key", "similarity", "embedding", "threshold", "algorithm", "sha256")


def report(studies, tokens, sid, expected=200, query=""):  # noqa: F811
    response = studies.post(f"/studies/agents/observations/{sid}{query}", headers=bearer(tokens))
    assert response.status_code == expected, response.text
    body = response.json()
    assert not [word for word in SECRETS if word in response.text.lower()]
    return body


def send(client, student_tokens, sid, seq, kind, policy="hybrid-1", **extra):
    item = local_event(seq, "TAB_HIDDEN")
    versions = {"IDENTITY_UNAVAILABLE": "identity-1", "PHONE_DETECTED": "obj-1"}
    item.update(
        event_type=kind,
        model_version=versions.get(kind, "browser-1"),
        policy_version=policy,
        offset_ms=0,
        **extra,
    )
    response = client.post(
        f"{API}/sessions/{sid}/events", headers=bearer(student_tokens), json=item
    )
    assert response.status_code == 200, response.text


def confirm_in_person(client, proctor_tokens, sid):
    response = client.post(
        f"{API}/sessions/{sid}/identity-hybrid/in-person",
        headers=bearer(proctor_tokens),
        json={"document_checked": True},
    )
    assert response.status_code == 200, response.text


def start(client, student_tokens, sid):
    response = client.post(f"{API}/sessions/{sid}/start", headers=bearer(student_tokens))
    assert response.status_code == 200, response.text


def recheck(client, tokens, sid, **body):
    return client.post(
        f"{API}/sessions/{sid}/identity-hybrid/recheck",
        headers=bearer(tokens),
        json={"document_checked": True, **body},
    )


def seen_everywhere(client, session_factory, proctor_tokens, admin_tokens, sid):
    """The same source and time in the monitor, the review and the session report."""

    async def exam():
        async with session_factory() as db:
            return await db.scalar(select(ExamSession.exam_id).where(ExamSession.id == sid))

    rows = client.get(f"{API}/exams/{run(exam())}/sessions", headers=bearer(proctor_tokens)).json()
    [row] = [item for item in rows if item["id"] == sid]
    detail = client.get(f"{API}/review/sessions/{sid}", headers=bearer(proctor_tokens)).json()
    summary = client.get(f"{API}/reports/sessions/{sid}", headers=bearer(admin_tokens)).json()
    assert row["identity_source"] == detail["identity"]["source"] == summary["identity_source"]
    assert (
        row["identity_verified_at"]
        == detail["identity"]["verified_at"]
        == summary["identity_verified_at"]
    )
    return row, detail, summary


@pytest.fixture
def hybrid(
    client,
    admin_tokens,
    teacher_tokens,
    student_tokens,
    media_off,  # noqa: F811
    session_factory,
):
    created, _ = hybrid_attempt(
        client, admin_tokens, teacher_tokens, student_tokens, session_factory
    )
    return created["id"]


def test_missing_media_is_a_gap_only_where_the_profile_keeps_media():
    assert evidence_state("SERVER_ASSISTED", False) == "MISSING"
    for profile in ("LOCAL_ONLY", "HYBRID_IDENTITY"):
        assert evidence_state(profile, False) == "NOT_REQUIRED_BY_POLICY"
    assert evidence_state("SERVER_ASSISTED", True) == "AVAILABLE"
    # An unknown profile excuses nothing.
    assert evidence_state("FUTURE", False) == "MISSING"


def test_only_gaps_inside_the_received_journal_are_reported():
    assert sequence_gaps([]) == [] == sequence_gaps([1, 2, 3])
    assert sequence_gaps([5, 1, 2, 9]) == [dict(first=3, last=4), dict(first=6, last=8)]
    assert sequence_gaps([3]) == [dict(first=1, last=2)]


def test_hybrid_admitted_by_the_server(
    client,
    studies,  # noqa: F811
    hybrid,
    pad,  # noqa: F811
    student_tokens,
    proctor_tokens,
    admin_tokens,
    session_factory,
):
    add_reference(session_factory)
    # Before admission there is no confirmation, and the exam requires one.
    before = report(studies, proctor_tokens, hybrid)
    assert (before["identity"], before["identity_at"]) == ("UNAVAILABLE", None)
    assert before["questions"] == ["VERIFY_IDENTITY"]
    token = challenge(client, student_tokens, hybrid).json()["challenge"]
    assert verify(client, student_tokens, hybrid, token, frame()).json()["outcome"] == "VERIFIED"
    start(client, student_tokens, hybrid)
    send(client, student_tokens, hybrid, 1, "TAB_HIDDEN")
    send(client, student_tokens, hybrid, 2, "CAMERA_LOST")

    body = report(studies, proctor_tokens, hybrid)
    assert body["profile"] == "HYBRID_IDENTITY"
    assert body["identity"] == "SERVER_VERIFIED" and body["identity_at"]
    # No video after admission is the policy, not a gap: no false question.
    assert {item["evidence"] for item in body["events"]} == {"NOT_REQUIRED_BY_POLICY"}
    assert body["missing"] == [] == body["questions"] == body["sequence_gaps"]
    assert {item["kind"]: item["technical"] for item in body["events"]} == {
        "TAB_HIDDEN": False,
        "CAMERA_LOST": True,
    }
    row, detail, _ = seen_everywhere(client, session_factory, proctor_tokens, admin_tokens, hybrid)
    assert (row["identity_source"], row["identity_status"]) == ("SERVER_VERIFIED", "VERIFIED")
    assert detail["processing_profile"] == "HYBRID_IDENTITY"


def test_hybrid_waiting_for_a_decision_and_confirmed_in_person(
    client,
    studies,  # noqa: F811
    hybrid,
    student_tokens,
    proctor_tokens,
    admin_tokens,
    session_factory,
):
    async def suspected():
        async with session_factory() as db:
            db.add(
                HybridIdentityAttempt(
                    organization_id="org-a",
                    session_id=hybrid,
                    user_id="student-a",
                    challenge_hash="0" * 64,
                    policy_version="hybrid-1",
                    expires_at=utc_now(),
                    used_at=utc_now(),
                    outcome="MANUAL_REVIEW",
                    reason="PAD_ATTACK_SUSPECTED",
                )
            )
            await db.commit()

    run(suspected())
    waiting = report(studies, proctor_tokens, hybrid)
    assert waiting["identity"] == "MANUAL_REVIEW" and waiting["questions"] == ["VERIFY_IDENTITY"]
    # The reason of the model is not a finding about the student and is not shown here.
    assert "PAD" not in str(waiting)
    confirm_in_person(client, proctor_tokens, hybrid)
    body = report(studies, proctor_tokens, hybrid)
    assert body["identity"] == "IN_PERSON_VERIFIED" and body["questions"] == []
    row, _, _ = seen_everywhere(client, session_factory, proctor_tokens, admin_tokens, hybrid)
    assert row["identity_status"] == "VERIFIED"


def test_local_only_confirmed_on_the_device(
    client,
    studies,  # noqa: F811
    admin_tokens,
    teacher_tokens,
    student_tokens,
    proctor_tokens,
    session_factory,
    monkeypatch,
):
    local_organization(client, admin_tokens, student_tokens, monkeypatch, session_factory)
    _, sid = begin(client, teacher_tokens, student_tokens, proctor_tokens)
    send(client, student_tokens, sid, 1, "TAB_HIDDEN", policy="local-1")
    # Event 2 never reached the server; nothing is invented for it.
    send(client, student_tokens, sid, 3, "PHONE_DETECTED", policy="local-1")
    body = report(studies, proctor_tokens, sid)
    assert (body["profile"], body["identity"]) == ("LOCAL_ONLY", "LOCAL_DEVICE_VERIFIED")
    assert body["missing"] == []
    assert body["sequence_gaps"] == [dict(first=2, last=2)]
    assert body["questions"] == ["CHECK_SEQUENCE"]
    assert len(body["events"]) == 2
    row, _, _ = seen_everywhere(client, session_factory, proctor_tokens, admin_tokens, sid)
    assert row["identity_status"] == "VERIFIED"
    # The repeated check belongs to HYBRID_IDENTITY: the frozen LOCAL_ONLY has no such step.
    refused = recheck(client, proctor_tokens, sid)
    assert refused.status_code == 409 and error_code(refused) == "POLICY_CONFLICT"


def test_server_assisted_keeps_its_photo_sources_and_clip_gaps(
    client,
    studies,  # noqa: F811
    teacher_tokens,
    student_tokens,
    proctor_tokens,
    admin_tokens,
    session_factory,
):
    info = running_session(client, teacher_tokens, student_tokens, requires_identity_check=True)
    sid = info["session_id"]
    assert report(studies, proctor_tokens, sid)["identity"] == "UNAVAILABLE"
    assert capture(client, student_tokens, sid).status_code == 200
    waiting = report(studies, proctor_tokens, sid)
    assert waiting["identity"] == "MANUAL_REVIEW" and "VERIFY_IDENTITY" in waiting["questions"]
    [check] = client.get(
        f"{API}/sessions/{sid}/identity-checks", headers=bearer(proctor_tokens)
    ).json()
    assert review_photo(client, proctor_tokens, sid, check["id"], "VERIFIED").status_code == 200
    start(client, student_tokens, sid)
    assert post_events(client, student_tokens, sid, event(1, "TAB_HIDDEN")).status_code == 200
    body = report(studies, proctor_tokens, sid)
    assert body["identity"] == "REVIEWER_VERIFIED" and body["identity_at"]
    # Here a clip is expected, so its absence stays a question.
    assert body["events"][0]["evidence"] == "MISSING" and body["questions"] == ["CHECK_GAPS"]

    async def change(**values):
        async with session_factory() as db:
            await db.execute(
                update(IdentityCheck).where(IdentityCheck.id == check["id"]).values(**values)
            )
            await db.commit()

    # The photo is deleted by its retention period; the decision about identity remains.
    run(change(deleted_at=utc_now(), expires_at=utc_now() - timedelta(days=1)))
    assert report(studies, proctor_tokens, sid)["identity"] == "REVIEWER_VERIFIED"
    run(change(reviewed_by=None, details_json={"face_match": {"decision": "MATCH"}}))
    assert report(studies, proctor_tokens, sid)["identity"] == "SERVER_VERIFIED"
    # VERIFIED without a reviewer and without a match proves nothing.
    run(change(details_json=None))
    assert report(studies, proctor_tokens, sid)["identity"] == "MANUAL_REVIEW"
    run(change(status="REJECTED"))
    row, _, _ = seen_everywhere(client, session_factory, proctor_tokens, admin_tokens, sid)
    assert (row["identity_source"], row["identity_status"]) == ("REJECTED", "REJECTED")


def test_exam_without_an_identity_check_asks_no_identity_question(
    client,
    studies,  # noqa: F811
    teacher_tokens,
    student_tokens,
    proctor_tokens,
):
    info = running_session(client, teacher_tokens, student_tokens, requires_identity_check=False)
    body = report(studies, proctor_tokens, info["session_id"])
    assert body["identity"] == "UNAVAILABLE" and body["identity_required"] is False
    assert body["questions"] == []


def test_interrupted_continuity_asks_for_the_document_until_it_is_checked(
    client,
    studies,  # noqa: F811
    hybrid,
    student_tokens,
    teacher_tokens,
    proctor_tokens,
    admin_tokens,
    session_factory,
):
    early = recheck(client, proctor_tokens, hybrid)
    assert early.status_code == 409 and error_code(early) == "SESSION_STATE_INVALID"
    confirm_in_person(client, proctor_tokens, hybrid)
    start(client, student_tokens, hybrid)
    row, _, _ = seen_everywhere(client, session_factory, proctor_tokens, admin_tokens, hybrid)
    assert row["identity_recheck_needed"] is False
    send(client, student_tokens, hybrid, 1, "IDENTITY_UNAVAILABLE")
    body = report(studies, proctor_tokens, hybrid)
    assert body["identity"] == "IN_PERSON_VERIFIED" and body["continuity_lost_at"]
    assert body["questions"] == ["RECHECK_DOCUMENT"]
    row, detail, _ = seen_everywhere(client, session_factory, proctor_tokens, admin_tokens, hybrid)
    assert row["identity_recheck_needed"] is True and detail["identity"]["continuity_lost_at"]

    # Neither the student nor a teacher can mark it, and not without the document.
    for tokens in (student_tokens, teacher_tokens):
        assert recheck(client, tokens, hybrid).status_code == 403
    assert recheck(client, proctor_tokens, hybrid, document_checked=False).status_code == 422
    assert recheck(client, proctor_tokens, hybrid, note="text").status_code == 422
    marked = recheck(client, proctor_tokens, hybrid)
    assert marked.status_code == 200, marked.text
    body = report(studies, proctor_tokens, hybrid)
    assert body["questions"] == [] and body["continuity_lost_at"] is None
    assert datetime.fromisoformat(body["rechecked_at"]) == datetime.fromisoformat(
        marked.json()["rechecked_at"]
    )
    # The mark is not an admission: the first method stays, for the staff and for the device.
    assert body["identity"] == "IN_PERSON_VERIFIED"
    status = client.get(
        f"{API}/me/sessions/{hybrid}/identity-status", headers=bearer(student_tokens)
    ).json()
    assert status["confirmation_method"] == "IN_PERSON"

    async def stored():
        async with session_factory() as db:
            session = await db.get(ExamSession, hybrid)
            risk = await db.get(SessionRisk, hybrid)
            audit = await db.scalar(
                select(func.count())
                .select_from(AuditLog)
                .where(AuditLog.action == "identity.document_rechecked")
            )
            return str(session.status), float(risk.score), audit

    assert run(stored()) == ("IN_PROGRESS", 0.0, 1)

    # A later interruption asks again: the previous mark says nothing about it.
    async def later():
        async with session_factory() as db:
            db.add(
                ProctoringEvent(
                    organization_id="org-a",
                    session_id=hybrid,
                    sequence_number=2,
                    event_type="IDENTITY_UNAVAILABLE",
                    source="browser",
                    started_at=utc_now() + timedelta(seconds=1),
                    severity="technical",
                    model_version="identity-1",
                    payload_json={},
                )
            )
            await db.commit()

    run(later())
    assert report(studies, proctor_tokens, hybrid)["questions"] == ["RECHECK_DOCUMENT"]
    # After the exam the uncertainty stays in the report, but nobody can be checked any more.
    client.post(f"{API}/sessions/{hybrid}/submit", headers=bearer(student_tokens))
    row, detail, _ = seen_everywhere(client, session_factory, proctor_tokens, admin_tokens, hybrid)
    assert row["identity_recheck_needed"] is False and detail["identity"]["continuity_lost_at"]
    assert recheck(client, proctor_tokens, hybrid).status_code == 409


def test_a_recheck_record_never_admits_an_attempt(client, hybrid, student_tokens, session_factory):
    assert "DOCUMENT_RECHECK" not in ADMISSION_SOURCES

    async def forge():
        async with session_factory() as db:
            db.add(
                LocalIdentityConfirmation(
                    organization_id="org-a",
                    session_id=hybrid,
                    user_id="student-a",
                    method="DOCUMENT_RECHECK",
                )
            )
            await db.execute(
                update(ExamSession).where(ExamSession.id == hybrid).values(status="READY")
            )
            await db.commit()

    run(forge())
    refused = client.post(f"{API}/sessions/{hybrid}/start", headers=bearer(student_tokens))
    assert refused.status_code == 409 and error_code(refused) == "IDENTITY_CHECK_REQUIRED"


def test_the_report_keeps_the_human_decision_and_the_appeal(
    client,
    studies,  # noqa: F811
    hybrid,
    student_tokens,
    proctor_tokens,
):
    confirm_in_person(client, proctor_tokens, hybrid)
    start(client, student_tokens, hybrid)
    send(client, student_tokens, hybrid, 1, "PHONE_DETECTED")
    [incident] = report(studies, proctor_tokens, hybrid)["incidents"]
    # The signal alone decides nothing.
    assert (incident["status"], incident["decisions"]) == ("NEEDS_REVIEW", [])
    client.post(f"{API}/sessions/{hybrid}/submit", headers=bearer(student_tokens))
    decided = review(client, proctor_tokens, incident["id"], "CONFIRMED", "hybrid-confirm-1")
    assert decided.status_code == 200, decided.text
    [incident] = report(studies, proctor_tokens, hybrid)["incidents"]
    assert (incident["status"], incident["decisions"]) == ("CONFIRMED", ["CONFIRMED"])
    assert incident["decided_at"]
    appealed = client.post(
        f"{API}/incidents/{incident['id']}/appeal",
        headers=bearer(student_tokens),
        json={"rationale": "Телефон лежал выключенным на столе."},
    )
    assert appealed.status_code in (200, 201), appealed.text
    [incident] = report(studies, proctor_tokens, hybrid)["incidents"]
    assert (incident["status"], incident["decisions"]) == ("APPEALED", ["CONFIRMED"])


def test_attempts_of_others_are_not_available(
    client,
    studies,  # noqa: F811
    hybrid,
    student_tokens,
    teacher_tokens,
    proctor_tokens,
    admin_tokens,
    session_factory,
):
    another = login(client, "student-a2@example.edu")
    for tokens in (student_tokens, another, teacher_tokens):
        report(studies, tokens, hybrid, expected=403)

    async def move():
        async with session_factory() as db:
            assert await timeline(db, "org-b", hybrid, None) is None
            exam = await db.scalar(select(ExamSession.exam_id).where(ExamSession.id == hybrid))
            await db.execute(update(Exam).where(Exam.id == exam).values(organization_id="org-b"))
            await db.execute(
                update(ExamSession)
                .where(ExamSession.id == hybrid)
                .values(organization_id="org-b", status="IN_PROGRESS")
            )
            await db.commit()

    run(move())
    for tokens in (proctor_tokens, admin_tokens):
        report(studies, tokens, hybrid, expected=404)
        assert recheck(client, tokens, hybrid).status_code == 404
        review_page = client.get(f"{API}/review/sessions/{hybrid}", headers=bearer(tokens))
        assert review_page.status_code == 404


def test_the_monitor_reads_identity_with_a_fixed_number_of_queries(session_factory):
    profiles = ("SERVER_ASSISTED", "LOCAL_ONLY", "HYBRID_IDENTITY", "FUTURE")

    def sessions(count):
        return [
            ExamSession(id=f"{profile}-{index}", processing_profile=profile)
            for profile in profiles
            for index in range(count)
        ]

    async def read(count):
        async with session_factory() as db:
            return await identity_summaries(db, sessions(count))

    with count_statements(session_factory) as few:
        run(read(1))
    with count_statements(session_factory) as many:
        result = run(read(30))
    assert len(few) == len(many) <= 4
    assert {item.source for item in result.values()} == {"UNAVAILABLE"}
    # An unknown profile confirms nothing and still asks for a decision.
    assert result["FUTURE-0"].unconfirmed
    assert set(ADMISSION_SOURCES.values()) <= set(get_args(IdentitySource))
