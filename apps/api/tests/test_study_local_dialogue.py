"""The study dialogue over HTTP: proposals, replays, voice consent and the linked session.

Plan P0-09 (the server checks the transition, its version and a repeated request and issues
only the permitted task) and P1-02 (voice needs its own consent; a changed input format is a
protocol deviation).
"""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.config import get_settings
from app.main import app
from app.models import AuditLog, ExamSession, uuid_str
from app.studies import graph
from app.studies.api import router
from app.studies.bank import template
from app.studies.models import Participation
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam
from tests.helpers_proctoring import run
from tests.test_processing_policy import choose_profile, enroll_mfa

API = "/api/v1"


@pytest.fixture
def media_off(monkeypatch):
    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)


@pytest.fixture
def study(monkeypatch, client, teacher_tokens, other_teacher_tokens, admin_tokens):
    """A client of the study API and a helper that opens a pilot protocol."""
    api = FastAPI()
    api.include_router(router)
    api.dependency_overrides = app.dependency_overrides.copy()
    http = TestClient(api)
    monkeypatch.setattr(get_settings(), "studies_enabled", True)

    def get(user):
        response = http.get("/studies", headers=bearer(user))
        assert response.status_code == 200, response.text
        return response.json()

    def send(user, action, obj=None, status=200, **fields):
        obj = obj or {}
        body = dict(
            target=obj.get("id", ""),
            expected_version=obj.get("version", 0),
            action=action,
            idempotency_key=fields.pop("key", uuid_str()),
            **fields,
        )
        response = http.post("/studies/commands", headers=bearer(user), json=body)
        assert response.status_code == status, (action, response.text)
        return response.json()

    def open_pilot(arm="C", **settings):
        monkeypatch.setattr("app.studies.api.block", lambda previous, arms: arm)
        draft = send(teacher_tokens, "save", bank=template(), **settings)
        review = send(teacher_tokens, "publish", draft)
        approved = send(admin_tokens, "approve", send(other_teacher_tokens, "approve", review))
        return send(admin_tokens, "open", send(admin_tokens, "freeze", approved))

    def task(user):
        return get(user)["tasks"][0]

    def answer(user, text, status=200, **fields):
        current = task(user)
        return send(
            user, "answer", current, status, turn_id=current["turn_id"], text=text, **fields
        )

    def propose(text, label=None, step=None, version=graph.VERSION):
        label = label or graph.classify(text)
        return dict(version=version, label=label, step=step or graph.step("MAIN", label))

    return type(
        "Study",
        (),
        dict(
            http=http,
            get=staticmethod(get),
            send=staticmethod(send),
            open_pilot=staticmethod(open_pilot),
            task=staticmethod(task),
            answer=staticmethod(answer),
            propose=staticmethod(propose),
        ),
    )


def stored(session_factory, participation_id):
    async def read():
        async with session_factory() as db:
            return (await db.get(Participation, participation_id)).data

    return run(read())


def code(response_json):
    return response_json["detail"]["code"]


def test_voice_needs_the_trial_and_the_participants_own_consent(
    study, client, student_tokens, session_factory
):
    active = study.open_pilot(voice_trial=True, voice_seconds=20)
    offer = study.get(student_tokens)["protocols"][0]
    assert offer["voice_trial"] is True and offer["session_required"] is False
    another = login(client, "student-a2@example.edu")
    with_voice = study.send(student_tokens, "join", active, consent=True, voice_consent=True)
    without = study.send(another, "join", active, consent=True)
    for user, voice in ((student_tokens, True), (another, False)):
        study.answer(user, "LEFT JOIN")
        view = study.task(user)
        assert view["state"] == "DIALOGUE"
        assert view["voice_trial"] is voice and view["voice_seconds"] == 20
        assert view["graph_version"] == graph.VERSION
        assert view["step"] == dict(stage="E", kind="MAIN")
        assert "routes" not in view and "arm" not in view
    assert stored(session_factory, with_voice["id"])["voice_consent_at"]
    assert stored(session_factory, without["id"])["voice_consent_at"] is None
    # Without consent a spoken answer is refused; the same text is accepted as text.
    text = "Потому что LEFT"
    refused = study.answer(
        another, text, 409, branch=study.propose(text), answer_method="VOICE_CONFIRMED"
    )
    assert code(refused) == "VOICE_TRIAL_ONLY"
    study.answer(another, text, branch=study.propose(text))
    assert "deviations" not in stored(session_factory, without["id"])
    # With consent: a confirmed spoken answer, then a typed one — a recorded deviation.
    study.answer(student_tokens, text, branch=study.propose(text), answer_method="VOICE_CONFIRMED")
    follow = "Строка остаётся"
    study.answer(
        student_tokens,
        follow,
        branch=dict(version=graph.VERSION, label="UNCERTAIN", step="ADVANCE"),
        answer_method="TEXT_FALLBACK",
    )
    data = stored(session_factory, with_voice["id"])
    assert [row["method"] for row in data["answers"]] == [
        "TEXT",
        "VOICE_CONFIRMED",
        "TEXT_FALLBACK",
    ]
    assert [(x["type"], x["method"]) for x in data["deviations"]] == [
        ("INPUT_FORMAT", "TEXT_FALLBACK")
    ]
    assert data["dialogue"] == dict(mandatory=["E"], clarifications=dict(E=1, A=0, T=0))


def test_a_repeated_request_does_not_double_the_answer(study, student_tokens, session_factory):
    active = study.open_pilot(voice_trial=True)
    joined = study.send(student_tokens, "join", active, consent=True)
    study.answer(student_tokens, "LEFT JOIN")
    before = study.task(student_tokens)
    text = "Всегда одна строка"
    body = dict(turn_id=before["turn_id"], text=text, branch=study.propose(text), key=uuid_str())
    first = study.send(student_tokens, "answer", before, **body)
    # The connection dropped before the receipt arrived: the browser sends the same command.
    again = study.send(student_tokens, "answer", before, **body)
    assert again == first
    data = stored(session_factory, joined["id"])
    assert [row["item"] for row in data["answers"]] == ["K01", "E01"]
    assert data["item"] == "A02" and data["dialogue"]["mandatory"] == ["E"]
    # The same key with another answer is refused, and so is a new key for the answered turn.
    changed = study.send(student_tokens, "answer", before, 409, **{**body, "text": "left"})
    assert code(changed) == "KEY_REUSED"
    stale = study.send(student_tokens, "answer", before, 409, **{**body, "key": uuid_str()})
    assert code(stale) == "VERSION_CONFLICT"
    assert len(stored(session_factory, joined["id"])["answers"]) == 2


def test_the_server_refuses_a_missing_proposal_another_version_and_a_wrong_step(
    study, student_tokens, session_factory
):
    active = study.open_pilot(voice_trial=True)
    joined = study.send(student_tokens, "join", active, consent=True)
    study.answer(student_tokens, "LEFT JOIN")
    text = "Потому что LEFT"
    assert code(study.answer(student_tokens, text, 422)) == "LOCAL_BRANCH_REQUIRED"
    old = study.propose(text, version="local-dialogue-1")
    assert code(study.answer(student_tokens, text, 409, branch=old)) == "GRAPH_VERSION_MISMATCH"
    wrong = study.propose(text, step="ADVANCE")
    assert code(study.answer(student_tokens, text, 409, branch=wrong)) == "INVALID_TRANSITION"
    # A proposal of the previous protocol version names an item: the schema no longer has it.
    legacy = dict(version="local-dialogue-1", label="PARTIAL", next_item="E01-C")
    study.answer(student_tokens, text, 422, branch=legacy)
    data = stored(session_factory, joined["id"])
    assert [row["item"] for row in data["answers"]] == ["K01"] and data["item"] == "E01"
    study.answer(student_tokens, text, branch=study.propose(text))
    assert study.task(student_tokens)["step"] == dict(stage="E", kind="CLARIFICATION")


def test_a_failed_voice_check_is_reported_without_any_measurement(
    study, student_tokens, session_factory
):
    active = study.open_pilot(voice_trial=True)
    joined = study.send(student_tokens, "join", active, consent=True, voice_consent=True)
    notice = dict(
        idempotency_key=uuid_str(),
        expected_version=study.task(student_tokens)["version"],
        target=joined["id"],
        reason="VOICE_UNAVAILABLE",
    )
    first = study.http.post("/studies/storage", headers=bearer(student_tokens), json=notice)
    assert first.status_code == 200, first.text
    again = study.http.post(
        "/studies/storage",
        headers=bearer(student_tokens),
        json={**notice, "idempotency_key": uuid_str()},
    )
    assert again.json() == first.json()
    extra = study.http.post(
        "/studies/storage",
        headers=bearer(student_tokens),
        json={**notice, "recognition_ms": 41000},
    )
    assert extra.status_code == 422

    async def notices():
        async with session_factory() as db:
            rows = await db.scalars(
                select(AuditLog).where(AuditLog.action == "study.voice_unavailable")
            )
            return [(row.object_id, row.new_values) for row in rows]

    assert run(notices()) == [(joined["id"], {"version": notice["expected_version"]})]


def test_a_local_only_organization_links_the_attempt_to_a_completed_local_session(
    study, client, media_off, admin_tokens, teacher_tokens, student_tokens, session_factory
):
    active = study.open_pilot()
    assert study.get(student_tokens)["protocols"][0]["session_required"] is False
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
    enroll_mfa(session_factory)
    assert study.get(student_tokens)["protocols"][0]["session_required"] is True
    missing = study.send(student_tokens, "join", active, 422, consent=True)
    assert code(missing) == "EXAM_SESSION_REQUIRED"
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    created = client.post(
        f"{API}/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment}
    )
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    pending = study.send(student_tokens, "join", active, 409, consent=True, session_id=sid)
    assert code(pending) == "SESSION_PENDING"

    async def complete():
        async with session_factory() as db:
            (await db.get(ExamSession, sid)).status = "COMPLETED"
            await db.commit()

    run(complete())
    joined = study.send(student_tokens, "join", active, consent=True, session_id=sid)

    async def linked():
        async with session_factory() as db:
            return (await db.get(Participation, joined["id"])).session_id

    assert run(linked()) == sid
    # The dialogue of a LOCAL_ONLY organization is validated against the graph even in text.
    study.answer(student_tokens, "LEFT JOIN")
    view = study.task(student_tokens)
    assert view["graph_version"] == graph.VERSION and view["voice_trial"] is False
    assert code(study.answer(student_tokens, "left", 422)) == "LOCAL_BRANCH_REQUIRED"
    study.answer(student_tokens, "left", branch=study.propose("left"))
    assert study.task(student_tokens)["step"] == dict(stage="E", kind="CLARIFICATION")
