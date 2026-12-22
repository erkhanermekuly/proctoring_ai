"""HYB-10: consent, entry level and sample size are approved with the study protocol."""

import json

import pytest
from sqlalchemy import select

from app.models import ExamSession, LocalIdentityConfirmation, SessionRisk
from app.studies import api as module
from app.studies import design
from app.studies.analysis import EXPORT_COLUMNS, verify
from app.studies.bank import digest, template
from app.studies.models import Participation, Protocol
from app.timeutils import utc_now
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam
from tests.helpers_proctoring import run
from tests.helpers_study import KSET, code, stored
from tests.test_acceptance_t05 import dialogue, path
from tests.test_processing_policy import choose_profile, enroll_mfa

API = "/api/v1"
PLAN = dict(error_b=0.3, effect_pp=15.0)


def test_the_sample_size_agrees_with_the_textbook_formula():
    # (1.95996 + 0.84162)^2 * (0.30 * 0.70 + 0.15 * 0.85) / 0.15^2 = 117.7
    size = design.sample_size(0.30, 15, dropout=0)
    assert size == dict(complete_per_group=118, per_group=118, total=354)
    # People who leave are invited in advance; a group is even for GENERAL and TARGET.
    assert design.sample_size(0.30, 15) == dict(complete_per_group=118, per_group=148, total=444)
    assert design.sample_size(0.30, 10)["complete_per_group"] > 2 * 118
    for wrong in ((0.1, 10), (0.1, 20), (1.0, 10), (0.3, 0)):
        with pytest.raises(ValueError):
            design.sample_size(*wrong)
    assert design.main(["--error-b", "0.3", "--effect", "15"]) == 0


def approved_bank():
    bank = template()
    bank["lecture_version"] = "lecture-2027-1"
    for row in bank["items"].values():
        row["version"] = "bank-2027-1"
    return bank


def closed_pilot(study, admin_tokens):
    active = study.open_pilot("C")
    study.send(admin_tokens, "close", active)


def test_the_main_sample_cannot_be_approved_on_drafts(
    study, client, teacher_tokens, admin_tokens, session_factory
):
    closed_pilot(study, admin_tokens)
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    consent = dict(design.consent_template(), version="consent-2027-1")
    settings = dict(mode="MAIN", bank=template())
    draft = study.send(teacher_tokens, "save", **settings)
    shown = study.get(teacher_tokens)["protocols"][0]
    assert {"baseline", "sample", "draft: consent", "draft: lecture"} <= set(shown["unsettled"])
    assert "draft: item K01" in shown["unsettled"]
    assert code(study.send(teacher_tokens, "publish", draft, 409)) == "DESIGN_UNSETTLED"
    # An exam of nobody and impossible assumptions are refused at once.
    unknown = dict(exam_id="no-such-exam", cutoff=60)
    reply = study.send(teacher_tokens, "save", draft, 422, **settings, baseline=unknown)
    assert code(reply) == "BASELINE_EXAM_NOT_FOUND"
    wrong = dict(error_b=0.1, effect_pp=20.0)
    reply = study.send(teacher_tokens, "save", draft, 422, **settings, sample=wrong)
    assert code(reply) == "SAMPLE_INVALID"
    ready = study.send(
        teacher_tokens,
        "save",
        draft,
        mode="MAIN",
        bank=approved_bank(),
        consent_text=consent,
        baseline=dict(exam_id=exam["exam_id"], cutoff=60),
        sample=PLAN,
    )
    shown = study.get(teacher_tokens)["protocols"][0]
    assert shown["unsettled"] == [] and shown["sample"]["total"] == 444
    assert shown["allocation"]["level_source"] == "BASELINE_EXAM"
    study.send(teacher_tokens, "publish", ready)


def test_a_pilot_keeps_its_drafts_and_has_no_sample(study, teacher_tokens):
    reply = study.send(teacher_tokens, "save", None, 422, bank=template(), sample=PLAN)
    assert code(reply) == "MAIN_ONLY"
    study.send(teacher_tokens, "save", bank=template())
    shown = study.get(teacher_tokens)["protocols"][0]
    assert shown["unsettled"] == [] and shown["sample"] is None
    assert shown["consent"] == design.consent_template()
    assert shown["allocation"]["level_source"] == "REPORTED_BY_PARTICIPANT"


def test_another_consent_text_is_another_protocol(study, teacher_tokens):
    draft = study.send(teacher_tokens, "save", bank=template())
    before = study.get(teacher_tokens)["protocols"][0]["digest"]
    text = dict(design.consent_template(), version="consent-2")
    study.send(teacher_tokens, "save", draft, bank=template(), consent_text=text)
    assert study.get(teacher_tokens)["protocols"][0]["digest"] != before


def test_the_participant_sees_the_text_and_the_agreement_names_it(
    study, student_tokens, session_factory
):
    active = study.open_pilot("C")
    offer = study.get(student_tokens)["protocols"][0]
    assert offer["consent"] == design.consent_template()
    assert (offer["level_required"], offer["full"]) == (True, False)
    joined = study.send(student_tokens, "join", active, consent=True, language="kk")
    agreed = stored(session_factory, joined["id"])["consent"]
    text = design.consent_template()
    assert agreed == dict(version="draft-1", language="kk", sha256=digest(text["kk"]))


def make_main(session_factory, protocol_id, **settings):
    """The pilot turned into a main protocol: the approval of it is tested above."""

    async def change():
        async with session_factory() as db:
            row = await db.get(Protocol, protocol_id)
            row.manifest = {**row.manifest, **settings}
            await db.commit()

    run(change())


def entry_exam(client, session_factory, teacher, users, scores):
    exam = create_published_exam(client, teacher, with_essay=False, max_attempts=2)
    for (user_id, tokens), (earned, graded) in zip(users, scores, strict=True):
        assignment = assign(client, teacher, exam["exam_id"], user_id)
        sid = client.post(
            f"{API}/sessions", headers=bearer(tokens), json={"assignment_id": assignment}
        ).json()["id"]

        async def finish(sid=sid, earned=earned, graded=graded):
            async with session_factory() as db:
                row = await db.get(ExamSession, sid)
                row.status = "COMPLETED"
                row.score_earned, row.score_possible = earned, 10
                row.grading_status = "GRADED" if graded else "PENDING_MANUAL"
                await db.commit()

        run(finish())
    return exam["exam_id"]


def test_the_entry_level_comes_from_the_exam_and_not_from_the_participant(
    study, client, teacher_tokens, student_tokens, session_factory
):
    second = login(client, "student-a2@example.edu")
    active = study.open_pilot("C")
    exam_id = entry_exam(client, session_factory, teacher_tokens, [], [])
    make_main(session_factory, active["id"], baseline=dict(exam_id=exam_id, cutoff=60))
    assert study.get(student_tokens)["protocols"][0]["level_required"] is False
    missing = study.send(student_tokens, "join", active, 409, consent=True, level="L2")
    assert code(missing) == "BASELINE_REQUIRED"
    users = [("student-a", student_tokens), ("student-a2", second)]
    exam_id = entry_exam(client, session_factory, teacher_tokens, users, [(6, True), (9, False)])
    make_main(session_factory, active["id"], baseline=dict(exam_id=exam_id, cutoff=60))
    # The participant names L1; the exam says L2.
    joined = study.send(student_tokens, "join", active, consent=True, level="L1")
    assert stored(session_factory, joined["id"])["level"] == "L2"
    pending = study.send(second, "join", active, 409, consent=True)
    assert code(pending) == "BASELINE_PENDING"
    assert design.entry_level(5.99, 10, 60) == "L1"


def test_recruitment_stops_at_the_approved_size(study, client, student_tokens, session_factory):
    second = login(client, "student-a2@example.edu")
    active = study.open_pilot("C")
    make_main(session_factory, active["id"], sample=dict(PLAN, total=1))
    joined = study.send(student_tokens, "join", active, consent=True)
    assert study.get(second)["protocols"][0]["full"] is True
    assert code(study.send(second, "join", active, 409, consent=True)) == "SAMPLE_FULL"
    # The one who was accepted goes on; a repeated request is not another person.
    again = study.send(student_tokens, "join", active, consent=True)
    assert again["id"] == joined["id"]


def test_nothing_of_a_withdrawn_participant_is_used(
    study, student_tokens, teacher_tokens, admin_tokens, session_factory
):
    active = study.open_pilot("C")
    joined = study.send(student_tokens, "join", active, consent=True)
    study.pass_test(student_tokens)
    for text in ("Всегда одна строка", "3", "LEFT JOIN"):
        study.answer(student_tokens, text)
    task = study.get(teacher_tokens)["tasks"][0]
    study.send(
        teacher_tokens,
        "score",
        task,
        scores=[2, 2, 1],
        fragments=["одна строка", "3", "LEFT JOIN"],
    )

    async def outcome():
        """A finished independent work: the pair the main comparison would count."""
        async with session_factory() as db:
            row = await db.get(Participation, joined["id"])
            row.data = {**row.data, "works": [dict(outcome=False, total=1.0, ratings=[])]}
            await db.commit()
            protocol = await db.get(Protocol, active["id"])
            used = module.dataset(protocol, [row])
            row.state = "WITHDRAWN"
            return used, module.dataset(protocol, [row])

    used, export = run(outcome())
    assert used["stats"]["C"]["full"] == 1 and used["stats"]["C"]["errors"] == 1
    (row,) = export["rows"]
    kept = {key: value for key, value in row.items() if value is not None}
    assert kept == dict(
        code=used["rows"][0]["code"],
        arm="C",
        language="ru",
        level="L1",
        status="WITHDRAWN",
        missing="WITHDRAWN",
    )
    # The person is counted as assigned and missing, never as a zero.
    assert (export["stats"]["C"]["full"], export["stats"]["C"]["missing"]) == (0, 1)
    assert set(row) == set(EXPORT_COLUMNS)
    assert verify(json.loads(json.dumps(export))) == []


IDENTITIES = {
    "server": ("SERVER_1TO1", []),
    "staff": ("IN_PERSON", ["IDENTITY_UNAVAILABLE", "DOCUMENT_RECHECK"]),
}


def hybrid_session(client, session_factory, teacher, tokens, user_id, how, risk):
    exam = create_published_exam(client, teacher, with_essay=False)
    assignment = assign(client, teacher, exam["exam_id"], user_id)
    sid = client.post(
        f"{API}/sessions", headers=bearer(tokens), json={"assignment_id": assignment}
    ).json()["id"]
    method, later = IDENTITIES[how]

    async def finish():
        async with session_factory() as db:
            session = await db.get(ExamSession, sid)
            assert session.processing_profile == "HYBRID_IDENTITY"
            session.status, session.started_at = "COMPLETED", utc_now()
            for name in (method, *(x for x in later if x == "DOCUMENT_RECHECK")):
                db.add(
                    LocalIdentityConfirmation(
                        organization_id="org-a",
                        session_id=sid,
                        user_id=user_id,
                        method=name,
                        confirmed_by=None if name == "SERVER_1TO1" else "proctor-a",
                    )
                )
            await db.merge(
                SessionRisk(
                    session_id=sid,
                    organization_id="org-a",
                    score=risk,
                    academic_raw=risk,
                    rule_version="test",
                    factors_json=[],
                    technical_json=[dict(event_type=x) for x in later],
                )
            )
            await db.commit()

    run(finish())
    return sid


def test_t05_hybrid_neither_the_risk_nor_the_way_identity_was_confirmed_changes_the_method(
    study, client, monkeypatch, admin_tokens, teacher_tokens, student_tokens, session_factory
):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)
    active = study.open_pilot("C")
    assert choose_profile(client, admin_tokens, "HYBRID_IDENTITY").status_code == 200
    people = {
        "server": ("student-a", student_tokens, 0),
        "staff": ("student-a2", login(client, "student-a2@example.edu"), 0.9),
    }
    prompts, data = {}, {}
    for how, (user_id, tokens, risk) in people.items():
        enroll_mfa(session_factory, user_id)
        sid = hybrid_session(client, session_factory, teacher_tokens, tokens, user_id, how, risk)
        assert code(study.send(tokens, "join", active, 422, consent=True)) == (
            "EXAM_SESSION_REQUIRED"
        )
        joined = study.send(tokens, "join", active, consent=True, session_id=sid)
        assert study.pass_test(tokens) == KSET
        prompts[how] = dialogue(study, tokens)
        task = next(x for x in study.get(teacher_tokens)["tasks"] if x["id"] == joined["id"])
        # The scorer sees nothing of the exam, the camera or the identity.
        assert set(task) == {"id", "version", "state", "answers", "rubric"}
        study.send(
            teacher_tokens,
            "score",
            task,
            scores=[2, 2, 1],
            fragments=["одна строка", "одна строка", "LEFT JOIN"],
        )
        data[how] = stored(session_factory, joined["id"])
        text = json.dumps(data[how], ensure_ascii=False)
        for secret in (sid, "SERVER_1TO1", "IN_PERSON", "IDENTITY", "RECHECK", "risk"):
            assert secret not in text, secret
    assert prompts["server"] == prompts["staff"]
    assert path(data["server"]) == path(data["staff"])
    assert data["server"]["prediction"] == data["staff"]["prediction"]

    async def exported():
        async with session_factory() as db:
            rows = list(await db.scalars(select(Participation)))
            return module.dataset(await db.get(Protocol, active["id"]), rows)

    export = run(exported())
    first, second = (
        {k: v for k, v in row.items() if k not in ("code", "dialogue_seconds")}
        for row in export["rows"]
    )
    assert first == second
