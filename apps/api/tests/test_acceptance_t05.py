"""Acceptance test T05: the method does not depend on the camera.

The same answers given with a different camera risk take the same branch and get the same
prediction. In group B the questions are fixed, in group C a multiplicity error changes the
variant. A request repeated after a dropped connection does not double the answer. In the
practice the group and the ratings of other experts stay hidden.
"""

import ast
import inspect
import json
from pathlib import Path

import pytest
from sqlalchemy import select

import app.studies as studies_package
from app.models import ExamSession, Role, SessionRisk, User, uuid_str
from app.risk_engine import calculate_risk
from app.studies import api as module
from app.studies.bank import template
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam
from tests.helpers_proctoring import run
from tests.helpers_study import KSET, stored
from tests.test_processing_policy import choose_profile, enroll_mfa
from tests.test_risk_engine import event

API = "/api/v1"
MULTIPLICITY = "Всегда одна строка"
SOLUTION = "SELECT d.id, COUNT(e.id) FROM d LEFT JOIN e ON e.d_id = d.id GROUP BY d.id"
ANSWERS = (MULTIPLICITY, MULTIPLICITY, SOLUTION)
PRACTICE = (
    "SELECT b.id, COUNT(l.id) FROM books b LEFT JOIN loans l ON l.book_id = b.id GROUP BY b.id"
)


def completed_session(client, session_factory, teacher, student, user_id, events):
    """A finished exam session of the student with the risk computed from `events`."""
    exam = create_published_exam(client, teacher, with_essay=False)
    assignment = assign(client, teacher, exam["exam_id"], user_id)
    created = client.post(
        f"{API}/sessions", headers=bearer(student), json={"assignment_id": assignment}
    )
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    risk = calculate_risk(events)

    async def finish():
        async with session_factory() as db:
            (await db.get(ExamSession, sid)).status = "COMPLETED"
            await db.merge(
                SessionRisk(
                    session_id=sid,
                    organization_id="org-a",
                    score=risk.score,
                    academic_raw=risk.academic_raw,
                    rule_version=risk.version,
                    factors_json=risk.factors,
                    technical_json=[],
                )
            )
            await db.commit()

    run(finish())
    return sid, risk.score


def dialogue(study, user):
    """Answer E, A and T with the same texts; returns the prompts the participant was shown."""
    prompts = []
    for text in ANSWERS:
        view = study.task(user)
        assert view["state"] == "DIALOGUE"
        prompts.append(view["prompt"])
        study.send(
            user,
            "answer",
            view,
            turn_id=view["turn_id"],
            text=text,
            branch=study.propose(text),
        )
    return prompts


def local_pilot(study, client, monkeypatch, admin_tokens, session_factory, arm, users):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)
    active = study.open_pilot(arm)
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
    for user_id in users:
        enroll_mfa(session_factory, user_id)
    return active


def path(data):
    return [
        (row["item"], row["label"], row["route"]["next_item_id"], row["route"]["reason_code"])
        for row in data["answers"]
        if "route" in row
    ]


def test_the_same_answers_with_a_different_camera_risk_take_the_same_branch_and_prediction(
    study, client, monkeypatch, admin_tokens, teacher_tokens, student_tokens, session_factory
):
    bank = template()
    calm, flagged = student_tokens, login(client, "student-a2@example.edu")
    active = local_pilot(
        study, client, monkeypatch, admin_tokens, session_factory, "C", ["student-a", "student-a2"]
    )
    quiet, low = completed_session(client, session_factory, teacher_tokens, calm, "student-a", [])
    noisy, high = completed_session(
        client,
        session_factory,
        teacher_tokens,
        flagged,
        "student-a2",
        [event("MULTIPLE_FACES"), event("PHONE_DETECTED")],
    )
    assert low == 0 and high > 0
    joined = {}
    prompts = {}
    for name, user, sid in (("calm", calm, quiet), ("flagged", flagged, noisy)):
        joined[name] = study.send(user, "join", active, consent=True, session_id=sid)
        assert study.pass_test(user) == KSET
        prompts[name] = dialogue(study, user)
        assert study.task(user)["state"] == "SCORE"
    # The same answers: the same questions and the same branch, whatever the camera saw.
    assert prompts["calm"] == prompts["flagged"]
    data = {name: stored(session_factory, row["id"]) for name, row in joined.items()}
    assert path(data["calm"]) == path(data["flagged"])
    # Group C: a multiplicity error changes the variant at every stage.
    assert prompts["calm"] == [bank["items"][item]["ru"] for item in ("E01", "A02", "T02")]
    assert [step[2] for step in path(data["calm"])] == ["A02", "T02", None]
    # The teacher sees the answers and the rubric, never the risk or the session.
    tasks = {task["id"]: task for task in study.get(teacher_tokens)["tasks"]}
    for row in joined.values():
        task = tasks[row["id"]]
        assert set(task) == {"id", "version", "state", "answers", "rubric"}
        study.send(
            teacher_tokens,
            "score",
            task,
            scores=[2, 2, 1],
            fragments=["одна строка", "одна строка", "LEFT JOIN"],
        )
    data = {name: stored(session_factory, row["id"]) for name, row in joined.items()}
    assert data["calm"]["prediction"] == data["flagged"]["prediction"]
    assert data["calm"]["prediction"] == dict(
        correct=10, valid=10, K=100, D=5, decision=True, missing=None
    )
    for name, sid in (("calm", quiet), ("flagged", noisy)):
        text = json.dumps(data[name], ensure_ascii=False)
        assert sid not in text and "risk" not in text.lower()

    async def risks():
        async with session_factory() as db:
            rows = await db.scalars(select(SessionRisk).order_by(SessionRisk.score))
            return [float(row.score) for row in rows]

    # The study left the proctoring result of both sessions as it was.
    assert run(risks()) == pytest.approx([low, high])


def test_group_b_keeps_the_fixed_questions_and_a_repeated_request_is_not_doubled(
    study, client, monkeypatch, admin_tokens, teacher_tokens, student_tokens, session_factory
):
    bank = template()
    active = local_pilot(
        study, client, monkeypatch, admin_tokens, session_factory, "B", ["student-a"]
    )
    sid, _ = completed_session(
        client, session_factory, teacher_tokens, student_tokens, "student-a", []
    )
    joined = study.send(student_tokens, "join", active, consent=True, session_id=sid)
    study.pass_test(student_tokens)
    view = study.task(student_tokens)
    body = dict(
        turn_id=view["turn_id"],
        text=MULTIPLICITY,
        branch=study.propose(MULTIPLICITY),
        key=uuid_str(),
    )
    receipt = study.send(student_tokens, "answer", view, **body)
    # The connection dropped before the receipt: the browser repeats the same command.
    for _ in range(3):
        assert study.send(student_tokens, "answer", view, **body) == receipt
    data = stored(session_factory, joined["id"])
    assert [row["item"] for row in data["answers"]] == [*KSET, "E01"]
    assert len({row["turn_id"] for row in data["answers"]}) == len(data["answers"])
    assert len({row["receipt"] for row in data["answers"]}) == len(data["answers"])
    prompts = [view["prompt"], *dialogue_rest(study, student_tokens)]
    # Group B: the same error, the fixed variants.
    assert prompts == [bank["items"][item]["ru"] for item in ("E01", "A01", "T01")]
    data = stored(session_factory, joined["id"])
    assert [step[2] for step in path(data)] == ["A01", "T01", None]
    assert [step[1] for step in path(data)][:2] == ["MISCONCEPTION", "MISCONCEPTION"]


def dialogue_rest(study, user):
    prompts = []
    for text in ANSWERS[1:]:
        view = study.task(user)
        prompts.append(view["prompt"])
        study.send(
            user,
            "answer",
            view,
            turn_id=view["turn_id"],
            text=text,
            branch=study.propose(text),
        )
    return prompts


def add_reviewers(client, session_factory):
    async def create():
        async with session_factory() as db:
            role = await db.scalar(
                select(Role).where(Role.code == "EXAM_COMMITTEE", Role.organization_id == "org-a")
            )
            known = await db.get(User, "committee-a")
            for index in range(2):
                db.add(
                    User(
                        organization_id="org-a",
                        email=f"t05-review{index}@example.edu",
                        full_name="Synthetic reviewer",
                        roles=[role],
                        password_hash=known.password_hash,
                    )
                )
            await db.commit()

    run(create())
    return [
        login(client, email)
        for email in (
            "committee-a@example.edu",
            "t05-review0@example.edu",
            "t05-review1@example.edu",
        )
    ]


def test_the_practice_hides_the_group_and_the_ratings_of_other_experts(
    study, client, teacher_tokens, student_tokens, session_factory
):
    experts = add_reviewers(client, session_factory)
    active = study.open_pilot("C")
    joined = study.send(student_tokens, "join", active, consent=True)
    study.pass_test(student_tokens)
    for text in ANSWERS:
        study.answer(student_tokens, text)
    task = next(x for x in study.get(teacher_tokens)["tasks"] if x["id"] == joined["id"])
    study.send(
        teacher_tokens,
        "score",
        task,
        scores=[2, 2, 1],
        fragments=["одна строка", "одна строка", "LEFT JOIN"],
    )
    hidden = ('"arm"', "prediction", '"K"', '"D"', "ratings", "scores", "experts", "decision")

    def student_page():
        page = json.dumps(study.get(student_tokens), ensure_ascii=False)
        assert not any(name in page for name in hidden), page
        return page

    assert study.task(student_tokens)["state"] == "PREDICTED"
    student_page()
    study.send(student_tokens, "start", study.task(student_tokens))
    view = study.task(student_tokens)
    assert view["state"] == "PRACTICE"
    assert view["prompt"] == template()["items"]["P01"]["ru"]
    student_page()
    study.send(student_tokens, "submit", view, turn_id=view["turn_id"], text=PRACTICE)

    def pending():
        return [(expert, task) for expert in experts for task in study.get(expert)["tasks"]]

    def expert_page(expert, *reasons):
        page = json.dumps(study.get(expert), ensure_ascii=False)
        # No group, no forecast, no participant, no other expert's rating or reason.
        for secret in (*hidden[:4], joined["id"], "student-a", *reasons):
            assert secret not in page, secret
        return page

    first, second = pending()
    for expert, task in (first, second):
        assert set(task) == {"id", "version", "solution", "prompt", "state"}
        assert task["state"] == "RATE" and task["solution"] == PRACTICE
        expert_page(expert)
    study.send(first[0], "rate", first[1], scores=[2, 2, 2], text="REASON-OF-THE-FIRST")
    # The second expert rates independently: the first rating is not shown.
    assert study.get(second[0])["tasks"] == [second[1]]
    expert_page(second[0], "REASON-OF-THE-FIRST")
    study.send(second[0], "rate", second[1], scores=[0, 0, 0], text="REASON-OF-THE-SECOND")
    # They disagree: an arbiter gets the same blind work, again without the two ratings.
    ((arbiter, work),) = pending()
    assert arbiter not in (first[0], second[0])
    assert set(work) == {"id", "version", "solution", "prompt", "state"}
    assert work["state"] == "ARBITRATE" and work["id"] == first[1]["id"]
    expert_page(arbiter, "REASON-OF-THE-FIRST", "REASON-OF-THE-SECOND")
    study.send(arbiter, "rate", work, scores=[2, 2, 1], text="REASON-OF-THE-ARBITER")
    assert pending() == []
    page = student_page()
    assert "REASON-OF" not in page
    data = stored(session_factory, joined["id"])
    assert [r["decision"] for r in data["works"][0]["ratings"]] == [True, False, True]
    assert data["works"][0]["outcome"] is True
    # The teacher who scored the dialogue does not see the expert ratings either.
    assert "REASON-OF" not in json.dumps(study.get(teacher_tokens), ensure_ascii=False)


def test_the_decision_code_has_no_access_to_proctoring_data():
    folder = Path(studies_package.__file__).parent
    # Classification, routing, the forecast, the schedule and the report: pure modules.
    for name in ("rules", "graph", "agents", "bank", "followup", "analysis"):
        source = (folder / f"{name}.py").read_text(encoding="utf-8")
        imported = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                imported.update(alias.name for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                imported.add(node.module or "")
        foreign = {
            module_name
            for module_name in imported
            if module_name.startswith("app.") and not module_name.startswith("app.studies")
        }
        assert foreign <= {"app.timeutils"}, (name, foreign)
        assert "risk" not in source.lower(), name
    # The steps that decide a branch and a forecast read the attempt and the protocol only.
    for step in (module.answer, module.score, module.release):
        text = inspect.getsource(step)
        assert "risk" not in text.lower() and "session" not in text.lower(), step.__name__
