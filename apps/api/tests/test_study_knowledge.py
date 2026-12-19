"""The knowledge set over HTTP: delivery, K, one group and one session per person.

Plan P1-01: K = 100 × correct / valid over an approved set; an answer is not counted twice
after a reconnect; an attempt is linked to one exam session; a group is not assigned again.
"""

from copy import deepcopy

from app.models import ExamSession, uuid_str
from app.studies.api import ALGORITHM
from app.studies.bank import knowledge_items, template
from app.studies.models import Participation, Protocol
from tests.conftest import bearer, login
from tests.helpers import assign, create_published_exam
from tests.helpers_proctoring import run
from tests.helpers_study import KSET, code, stored
from tests.test_processing_policy import choose_profile, enroll_mfa

API = "/api/v1"
# The view carries the attempt's own version; nothing of the item but its text and options.
HIDDEN = ("key", "family", "difficulty", "valid", "languages", "purpose", "arm", "avoid", "item")


def test_the_test_shows_options_and_position_and_hides_the_key(study, student_tokens):
    bank = template()
    active = study.open_pilot("A")
    study.send(student_tokens, "join", active, consent=True, language="kk")
    for position, item in enumerate(KSET, start=1):
        view = study.task(student_tokens)
        assert view["state"] == "TEST"
        assert view["prompt"] == bank["items"][item]["kk"]
        assert view["choices"] == bank["items"][item]["choices"]
        assert view["test"] == dict(position=position, total=len(KSET))
        assert not any(name in view for name in HIDDEN)
        study.send(
            student_tokens,
            "answer",
            view,
            turn_id=view["turn_id"],
            text=bank["items"][item]["key"],
        )
    assert study.task(student_tokens)["state"] == "PREDICTED"


def test_a_repeated_answer_after_a_reconnect_is_counted_once(
    study, student_tokens, session_factory
):
    active = study.open_pilot("A")
    joined = study.send(student_tokens, "join", active, consent=True)
    first = study.task(student_tokens)
    body = dict(turn_id=first["turn_id"], text="LEFT JOIN", key=uuid_str())
    receipt = study.send(student_tokens, "answer", first, **body)
    # The receipt was lost: the same command is sent again, then a fresh one for the same turn.
    assert study.send(student_tokens, "answer", first, **body) == receipt
    stale = study.send(student_tokens, "answer", first, 409, **{**body, "key": uuid_str()})
    assert code(stale) == "VERSION_CONFLICT"
    current = study.task(student_tokens)
    old_turn = study.send(
        student_tokens, "answer", current, 409, turn_id=first["turn_id"], text="NULL"
    )
    assert code(old_turn) == "STEP_CHANGED"
    outside = study.send(
        student_tokens, "answer", current, 422, turn_id=current["turn_id"], text="null value"
    )
    assert code(outside) == "CHOICE_REQUIRED"
    assert study.pass_test(student_tokens, wrong={"K03", "K06", "K09"}) == KSET[1:]
    data = stored(session_factory, joined["id"])
    assert [row["item"] for row in data["answers"]] == KSET
    assert (data["correct"], data["valid"]) == (7, 10)
    assert data["prediction"]["K"] == 70 and data["prediction"]["decision"] is True


def test_a_protocol_needs_an_approved_knowledge_set(study, teacher_tokens, session_factory):
    bank = template()
    for item in knowledge_items(bank)[1:]:
        bank["items"][item]["valid"] = False
    refused = study.send(teacher_tokens, "save", status=422, bank=bank)
    assert code(refused) == "KNOWLEDGE_SET_REQUIRED"
    bank["items"]["K02"]["valid"] = True
    study.send(teacher_tokens, "save", bank=bank)
    home = study.get(teacher_tokens)
    assert home["algorithm"] == ALGORITHM
    record = home["protocols"][0]
    assert record["algorithm"] == ALGORITHM
    # What the two reviewers approve: the number and the spread of the valid items.
    assert record["knowledge"] == dict(
        total=10, valid=2, families={"join-type": 1, "null-fill": 1}, difficulty={"1": 2}
    )
    # The allocation rule is part of the approved settings.
    assert record["allocation"] == dict(
        arms=["A", "B", "C"],
        strata=["language", "level"],
        level_source="REPORTED_BY_PARTICIPANT",
        recommendation=["GENERAL", "TARGET"],
        recommendation_strata=["arm"],
    )


def test_a_group_is_assigned_once(study, client, monkeypatch, admin_tokens, student_tokens):
    active = study.open_pilot("B")
    joined = study.send(student_tokens, "join", active, consent=True, language="ru", level="L1")

    # Another draw would give another group; the repeated request returns the same attempt.
    monkeypatch.setattr("app.studies.api.block", lambda previous, arms: "C")
    again = study.send(student_tokens, "join", active, consent=True, language="kk", level="L2")
    assert again["id"] == joined["id"] and again["version"] == joined["version"]
    study.send(student_tokens, "withdraw", study.task(student_tokens))
    study.send(admin_tokens, "close", active)
    # A new protocol never assigns a group to a person who has been in the study.
    reopened = study.open_pilot("C")
    assert reopened["id"] != active["id"]
    assert study.get(student_tokens)["protocols"] == []
    refused = study.send(student_tokens, "join", reopened, 403, consent=True)
    assert code(refused) == "PILOT_PARTICIPANT"
    another = login(client, "student-a2@example.edu")
    assert study.get(another)["protocols"][0]["id"] == reopened["id"]
    study.send(another, "join", reopened, consent=True)


def test_the_repeated_request_keeps_the_group_and_the_stratum(
    study, monkeypatch, student_tokens, session_factory
):
    active = study.open_pilot("B")
    joined = study.send(student_tokens, "join", active, consent=True, language="ru", level="L1")
    monkeypatch.setattr("app.studies.api.block", lambda previous, arms: "C")
    study.send(student_tokens, "join", active, consent=True, language="kk", level="L2")
    data = stored(session_factory, joined["id"])
    assert (data["arm"], data["language"], data["level"], data["position"]) == ("B", "ru", "L1", 1)

    async def count():
        from sqlalchemy import func, select

        async with session_factory() as db:
            return await db.scalar(select(func.count()).select_from(Participation))

    assert run(count()) == 1


def test_one_exam_session_backs_one_attempt(
    study, client, monkeypatch, admin_tokens, teacher_tokens, student_tokens, session_factory
):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "session_recording_enabled", False)
    monkeypatch.setattr(get_settings(), "live_view_enabled", False)
    active = study.open_pilot("A")
    assert choose_profile(client, admin_tokens, "LOCAL_ONLY").status_code == 200
    enroll_mfa(session_factory)
    exam = create_published_exam(client, teacher_tokens, with_essay=False)
    assignment = assign(client, teacher_tokens, exam["exam_id"], "student-a")
    created = client.post(
        f"{API}/sessions", headers=bearer(student_tokens), json={"assignment_id": assignment}
    )
    assert created.status_code == 201, created.text
    sid = created.json()["id"]

    async def prepare():
        async with session_factory() as db:
            (await db.get(ExamSession, sid)).status = "COMPLETED"
            # The session already backs another attempt.
            db.add(
                Participation(
                    id=uuid_str(),
                    protocol=active["id"],
                    student="student-a2",
                    session_id=sid,
                    version=1,
                    state="WITHDRAWN",
                    data=dict(language="ru", level="L1", arm="A", position=1, answers=[], works=[]),
                )
            )
            await db.commit()

    run(prepare())
    refused = study.send(student_tokens, "join", active, 409, consent=True, session_id=sid)
    assert code(refused) == "SESSION_LINKED"

    async def release():
        async with session_factory() as db:
            from sqlalchemy import select

            other = await db.scalar(
                select(Participation).where(Participation.student == "student-a2")
            )
            other.session_id = None
            await db.commit()

    run(release())
    joined = study.send(student_tokens, "join", active, consent=True, session_id=sid)

    async def linked():
        async with session_factory() as db:
            return (await db.get(Participation, joined["id"])).session_id

    assert run(linked()) == sid


def test_settings_of_an_earlier_version_are_saved_again_before_recruitment(
    study, teacher_tokens, other_teacher_tokens, admin_tokens, student_tokens, session_factory
):
    draft = study.send(teacher_tokens, "save", bank=template())

    def outdate(state):
        async def commit():
            async with session_factory() as db:
                row = await db.get(Protocol, draft["id"])
                manifest = deepcopy(row.manifest)
                manifest["algorithm"] = "sql-v2"
                manifest.pop("knowledge", None)
                row.manifest = manifest
                row.state = state
                await db.commit()
                return dict(id=row.id, version=row.version, state=state)

        return run(commit())

    old = outdate("DRAFT")
    assert code(study.send(teacher_tokens, "publish", old, 409)) == "RESAVE"
    review = outdate("REVIEW")
    assert code(study.send(other_teacher_tokens, "approve", review, 409)) == "RESAVE"
    frozen = outdate("FROZEN")
    assert code(study.send(admin_tokens, "open", frozen, 409)) == "RESAVE"
    assert study.get(student_tokens)["protocols"] == []
    # Frozen settings cannot be edited; a reviewer returns the outdated ones to the author.
    study.send(teacher_tokens, "reject", frozen, 403)
    returned = study.send(admin_tokens, "reject", frozen)
    assert returned["state"] == "DRAFT"
    saved = study.send(teacher_tokens, "save", returned, bank=template())
    assert study.get(teacher_tokens)["protocols"][0]["algorithm"] == ALGORITHM
    opened = study.send(admin_tokens, "open", study.approve(saved))
    assert opened["state"] == "PILOT"
    # Current frozen settings stay frozen.
    assert study.send(admin_tokens, "reject", opened, 403)


def test_groups_are_balanced_inside_every_language_and_entry_level(monkeypatch):
    import asyncio
    from types import SimpleNamespace

    from app.studies import api as module

    enrolled = []

    async def everyone(db, pr):
        return enrolled

    async def free(db, pr, uid):
        return True

    async def server_assisted(db, org):
        return "SERVER_ASSISTED"

    monkeypatch.setattr(module, "people", everyone)
    monkeypatch.setattr(module, "eligible", free)
    monkeypatch.setattr(module, "organization_profile", server_assisted)
    protocol = SimpleNamespace(
        id="protocol", state="PILOT", version=1, manifest=dict(bank=template(), minutes=15)
    )
    strata = [("ru", "L1"), ("kk", "L2"), ("ru", "L2"), ("kk", "L1")]
    # Participants of the four strata arrive interleaved, nine in each.
    for index in range(36):
        language, level = strata[(index * 7) % 4]
        command = SimpleNamespace(
            expected_version=1,
            consent=True,
            session_id=None,
            language=language,
            level=level,
            voice_consent=False,
        )
        person = SimpleNamespace(user=SimpleNamespace(id=f"u{index}"), organization_id="org")
        asyncio.run(module.enroll(SimpleNamespace(add=enrolled.append), protocol, command, person))
    assert len(enrolled) == 36
    for language, level in strata:
        arms = [
            row.data["arm"]
            for row in sorted(
                (
                    row
                    for row in enrolled
                    if (row.data["language"], row.data["level"]) == (language, level)
                ),
                key=lambda row: row.data["position"],
            )
        ]
        assert len(arms) == 9
        # Every block of three inside a stratum holds each group once.
        assert all(sorted(arms[i : i + 3]) == ["A", "B", "C"] for i in range(0, 9, 3)), arms
