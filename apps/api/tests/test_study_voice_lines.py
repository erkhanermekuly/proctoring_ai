"""HYB-08: a voice trial is approved with its recordings or does not open at all."""

import json
import re
from pathlib import Path

import pytest

from app.models import uuid_str
from app.studies import graph, voice
from app.studies.bank import digest, template
from app.studies.models import Protocol
from tests.conftest import login
from tests.helpers_proctoring import run
from tests.helpers_study import code, recordings, stored

WEB = Path(__file__).resolve().parents[2] / "web"


def test_every_question_and_clarification_needs_both_languages():
    needed = voice.required(template())
    assert sorted(needed.values()) == sorted(
        f"{item}.{language}"
        for item in ("E01", "E01-C", "A01", "A01-C", "A02", "T01", "T01-C", "T02")
        for language in ("ru", "kk")
    )
    # The knowledge test and the practical works are never read aloud.
    assert len(needed) == 16
    manifest = dict(bank=template(), voice_trial=True, voice_lines={})
    assert len(voice.missing(manifest)) == 16
    assert voice.missing({**manifest, "voice_trial": False}) == []


def test_only_recordings_of_the_lines_of_this_bank_are_accepted():
    bank = template()
    lines = recordings(bank)
    key = next(iter(lines))
    foreign = "a" * 64
    offered = {
        **lines,
        foreign: dict(file=f"ru/{foreign}.ogg", sha256=foreign),
        # The file of another line under this key.
        key: dict(file=f"ru/{foreign}.ogg", sha256=foreign),
    }
    taken = voice.accepted(bank, offered)
    assert set(taken) == set(lines) - {key}
    # A changed text loses its recording; white space and composition do not matter.
    bank["items"]["E01"]["ru"] = (
        "  Почему после LEFT JOIN\u00a0 останется\nстудент без работ?\ufeff"
    )
    assert voice.missing(dict(bank=bank, voice_trial=True, voice_lines=lines)) == []
    bank["items"]["E01"]["ru"] += " Объясните."
    changed = dict(bank=bank, voice_trial=True, voice_lines=lines)
    assert voice.missing(changed) == ["E01.ru"]
    assert voice.approved_line(changed, "E01", "ru") is None
    assert voice.approved_line(changed, "E01", "kk")["file"].startswith("kk/")
    assert voice.prompt_key("ru", "и\u0306") == voice.prompt_key("ru", "й")


def test_an_incomplete_voice_trial_stays_a_draft_and_the_reviewers_sign_the_recordings(
    study, teacher_tokens
):
    lines = recordings(template())
    gone = next(key for key, name in voice.required(template()).items() if name == "T01-C.kk")
    partial = {key: line for key, line in lines.items() if key != gone}
    settings = dict(bank=template(), voice_trial=True)
    draft = study.send(teacher_tokens, "save", voice_lines=partial, **settings)
    shown = study.get(teacher_tokens)["protocols"][0]
    assert shown["voice_missing"] == ["T01-C.kk"] and len(shown["voice_lines"]) == 15
    refused = study.send(teacher_tokens, "publish", draft, 409)
    assert code(refused) == "VOICE_LINES_REQUIRED"
    complete = study.send(teacher_tokens, "save", draft, voice_lines=lines, **settings)
    first = study.get(teacher_tokens)["protocols"][0]
    assert first["voice_missing"] == [] and first["voice_lines"] == lines
    # Another recording of the same text is another protocol to approve.
    replaced = {**lines, gone: {**lines[gone], "sha256": "b" * 64}}
    again = study.send(teacher_tokens, "save", complete, voice_lines=replaced, **settings)
    second = study.get(teacher_tokens)["protocols"][0]
    assert second["digest"] != first["digest"]
    # A text pilot has no recordings and does not need them.
    text = study.send(teacher_tokens, "save", again, bank=template(), voice_lines=lines)
    shown = study.get(teacher_tokens)["protocols"][0]
    assert shown["voice_trial"] is False and shown["voice_lines"] == {}
    study.send(teacher_tokens, "publish", text)


def test_a_line_outside_the_application_is_not_a_recording(study, teacher_tokens):
    key = next(iter(recordings(template())))
    for line in (
        dict(file=f"https://cdn.example/{key}.ogg", sha256=key),
        dict(file=f"../ru/{key}.ogg", sha256=key),
        dict(file=f"ru/{key}.exe", sha256=key),
        dict(file=f"ru/{key}.ogg", sha256="short"),
        dict(file=f"ru/{key}.ogg", sha256=key, audio="AAAA"),
    ):
        study.send(
            teacher_tokens,
            "save",
            None,
            422,
            bank=template(),
            voice_trial=True,
            voice_lines={key: line},
        )


def test_a_frozen_voice_trial_from_before_the_recordings_returns_to_the_author(
    study, teacher_tokens, admin_tokens, session_factory
):
    draft = study.send(
        teacher_tokens,
        "save",
        bank=template(),
        voice_trial=True,
        voice_lines=recordings(template()),
    )
    frozen = study.approve(draft)

    async def age():
        async with session_factory() as db:
            row = await db.get(Protocol, frozen["id"])
            row.manifest = {k: v for k, v in row.manifest.items() if k != "voice_lines"}
            row.fingerprint = digest(row.manifest)
            await db.commit()

    run(age())
    assert code(study.send(admin_tokens, "open", frozen, 409)) == "VOICE_LINES_REQUIRED"
    returned = study.send(admin_tokens, "reject", frozen)
    assert returned["state"] == "DRAFT"


def test_the_participant_gets_the_approved_line_and_the_format_is_recorded(
    study, client, student_tokens, session_factory
):
    active = study.open_pilot("C", voice_trial=True)
    silent = login(client, "student-a2@example.edu")
    joined = study.send(student_tokens, "join", active, consent=True, voice_consent=True)
    study.send(silent, "join", active, consent=True)
    study.pass_test(silent)
    assert "voice_line" not in study.task(student_tokens)
    study.pass_test(student_tokens)
    bank, lines = template(), recordings(template())
    view = study.task(student_tokens)
    assert view["voice_line"] == lines[voice.prompt_key("ru", bank["items"]["E01"]["ru"])]
    # Without the consent there is no recording and no voice format.
    assert "voice_line" not in study.task(silent)
    text = "Потому что LEFT"
    refused = study.answer(silent, text, 409, branch=study.propose(text), question_voice="RECORDED")
    assert code(refused) == "VOICE_TRIAL_ONLY"

    unknown = dict(version=graph.VERSION, label="UNCERTAIN", step="ADVANCE")
    study.answer(
        student_tokens,
        text,
        branch=study.propose(text),
        answer_method="VOICE_CONFIRMED",
        question_voice="RECORDED",
    )
    for sent in ("DEVICE", "UNAVAILABLE"):
        study.answer(
            student_tokens,
            "Строка остаётся",
            branch=unknown,
            answer_method="VOICE_CONFIRMED",
            question_voice=sent,
        )
    # An old tab does not name the format: it is unknown, not a deviation.
    body = dict(branch=unknown, answer_method="VOICE_CONFIRMED", key=uuid_str())
    study.answer(student_tokens, "Строка остаётся", 422, **body, question_voice="LOUD")
    study.answer(student_tokens, "Строка остаётся", **body)
    data = stored(session_factory, joined["id"])
    dialogue = [row for row in data["answers"] if row["item"][0] in "EAT"]
    assert [row["question_voice"] for row in dialogue] == [
        "RECORDED",
        "DEVICE",
        "UNAVAILABLE",
        None,
    ]
    assert [(x["type"], x["item"], x["method"]) for x in data["deviations"]] == [
        ("QUESTION_FORMAT", "E01-C", "DEVICE"),
        ("QUESTION_FORMAT", "A01", "UNAVAILABLE"),
    ]


@pytest.mark.skipif(not WEB.exists(), reason="apps/web is not available")
def test_the_browser_and_the_server_agree_on_the_form_of_a_line():
    source = (WEB / "src/speech/questionVoice.ts").read_text(encoding="utf-8")
    pattern = re.search(r"const FILE = /(.+)/;", source)[1].replace("\\/", "/")
    assert pattern == voice.FILE
    # The shipped manifest is empty until the methodologist records the approved lines.
    shipped = json.loads((WEB / "public/audio/prompts/manifest.json").read_text(encoding="utf-8"))
    assert shipped["version"] == 1
