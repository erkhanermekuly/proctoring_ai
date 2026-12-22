"""The knowledge set of SQL.JOIN.01 and the indicator K (plan P1-01)."""

from copy import deepcopy
from types import SimpleNamespace

import pytest

from app.studies.agents import inspect_bank
from app.studies.api import answer, turn
from app.studies.bank import (
    DRAFT_VERSION,
    EXERCISES,
    control_leaks,
    coverage,
    knowledge_items,
    knowledge_summary,
    purpose,
    template,
)
from app.studies.rules import delivered_items, knowledge_score, matches_key, predict


def take_test(bank, wrong, arm="A", language="ru", threshold=70):
    """Answer the knowledge test through `answer`; returns the participation data."""
    protocol = SimpleNamespace(manifest={"bank": bank, "threshold": threshold, "minutes": 15})
    participant = SimpleNamespace(state="TEST")
    data = {"arm": arm, "language": language, "answers": []}
    ordered = delivered_items(bank, language)
    turn(data, ordered[0])
    for position, item in enumerate(ordered):
        assert participant.state == "TEST" and data["item"] == item
        row = bank["items"][item]
        text = (
            next(x for x in row["choices"] if not matches_key(x, row["key"]))
            if item in wrong
            else row["key"]
        )
        command = SimpleNamespace(
            text=text, turn_id=data["turn"], answer_method="TEXT", question_voice=None
        )
        answer(participant, data, command, protocol, str(position))
    return participant, data


def test_seven_correct_of_ten_valid_items_give_seventy_percent():
    bank = template()
    assert coverage(bank) == {"missing_slots": [], "duplicate_items": []}
    assert inspect_bank(bank) == []
    participant, data = take_test(bank, wrong={"K03", "K06", "K09"})
    assert participant.state == "PREDICTED"
    assert (data["correct"], data["valid"]) == (7, 10)
    assert data["prediction"]["K"] == 70
    # Group A is predicted by the test alone: 70% meets the threshold of 70.
    assert data["prediction"]["decision"] is True
    assert take_test(bank, wrong={"K03", "K06", "K09", "K10"})[1]["prediction"]["K"] == 60


def test_every_item_carries_version_languages_family_purpose_and_status():
    bank = template()
    for code, row in bank["items"].items():
        assert row["version"] == DRAFT_VERSION and row["languages"] == ["ru", "kk"]
        assert row["family"] and row["valid"] is True
        assert row["purpose"] == purpose(code)
    assert {purpose(code) for code in bank["items"]} == {
        "KNOWLEDGE",
        "DIALOGUE",
        "CLARIFICATION",
        "PRACTICE",
        "FOLLOWUP",
    }
    summary = knowledge_summary(bank)
    assert summary["total"] == summary["valid"] == 10
    assert sum(summary["families"].values()) == sum(summary["difficulty"].values()) == 10
    # Items of one family are not duplicates of each other; an equal text is.
    assert summary["families"]["join-type"] == 2
    bank["items"]["K08"]["ru"] = bank["items"]["K01"]["ru"]
    assert coverage(bank)["duplicate_items"] == ["K01/K08.ru"]


@pytest.mark.parametrize(
    "change, slot",
    [
        (lambda row: row.pop("version"), "K02.version"),
        (lambda row: row.update(version=" "), "K02.version"),
        (lambda row: row.update(languages=["ru"]), "K02.languages"),
        (lambda row: row.pop("languages"), "K02.languages"),
        (lambda row: row.update(purpose="DIALOGUE"), "K02.purpose"),
        (lambda row: row.update(valid=1), "K02.valid"),
        (lambda row: row.pop("valid"), "K02.valid"),
        (lambda row: row.update(choices=["NULL"]), "K02.choices"),
    ],
)
def test_incomplete_item_metadata_is_refused(change, slot):
    bank = template()
    change(bank["items"]["K02"])
    assert coverage(bank)["missing_slots"] == [slot]


def test_only_a_knowledge_item_can_be_withdrawn_and_variants_stay_comparable():
    bank = template()
    bank["items"]["E01"]["valid"] = False
    assert coverage(bank)["missing_slots"] == ["E01.valid"]
    bank = template()
    bank["items"]["A02"]["family"] = "other"
    assert coverage(bank)["missing_slots"] == ["A02.family"]
    bank = template()
    bank["items"]["T02"]["difficulty"] = 5
    assert [x["code"] for x in inspect_bank(bank)] == ["LEVEL_MISMATCH"]


def test_a_withdrawn_item_is_neither_asked_nor_counted():
    bank = template()
    for code in ("K04", "K07"):
        bank["items"][code]["valid"] = False
    assert coverage(bank) == {"missing_slots": [], "duplicate_items": []}
    assert knowledge_summary(bank)["valid"] == 8
    assert delivered_items(bank, "kk") == [
        k for k in knowledge_items(bank) if k not in ("K04", "K07")
    ]
    _, data = take_test(bank, wrong={"K01", "K02"}, language="kk")
    assert [row["item"] for row in data["answers"]] == delivered_items(bank, "kk")
    assert (data["correct"], data["valid"]) == (6, 8)
    assert data["prediction"]["K"] == 75


def test_an_answer_counts_once_whatever_is_recorded_after_it():
    bank = template()
    answers = [dict(item=code, text=bank["items"][code]["key"]) for code in knowledge_items(bank)]
    assert knowledge_score(bank, "ru", answers) == (10, 10)
    # A record repeated after a reconnect neither adds a point nor replaces the first answer.
    repeated = [*answers, answers[0], dict(item="K02", text="0")]
    assert knowledge_score(bank, "ru", repeated) == (10, 10)
    late = [dict(item="K01", text="INNER JOIN"), *answers]
    assert knowledge_score(bank, "ru", late) == (9, 10)
    # A dialogue answer is not a knowledge item.
    assert knowledge_score(bank, "ru", [*answers, dict(item="E01", text="LEFT JOIN")]) == (10, 10)


def test_a_zero_denominator_is_a_gap_and_not_a_zero():
    assert predict("A", 0, 0, None, 70) == dict(
        correct=0, valid=0, K=None, D=None, decision=None, missing="NO_VALID_ITEMS"
    )
    assert predict("C", 0, 0, [2, 2, 2], 70)["decision"] is None
    bank = template()
    for code in knowledge_items(bank):
        bank["items"][code]["valid"] = False
    assert knowledge_summary(bank)["valid"] == 0 and delivered_items(bank, "ru") == []
    assert knowledge_score(bank, "ru", [dict(item="K01", text="LEFT JOIN")]) == (0, 0)
    # A protocol saved before the knowledge set carries no status: its item is not valid.
    legacy = template()
    for key in ("version", "languages", "purpose", "valid"):
        legacy["items"]["K01"].pop(key)
    assert "K01" not in delivered_items(legacy, "ru")
    protocol = SimpleNamespace(manifest={"bank": bank, "threshold": 70, "minutes": 15})
    participant = SimpleNamespace(state="TEST")
    data = {"arm": "A", "language": "ru", "answers": []}
    turn(data, "K01")
    command = SimpleNamespace(
        text="LEFT JOIN", turn_id=data["turn"], answer_method="TEXT", question_voice=None
    )
    answer(participant, data, command, protocol, "r")
    assert participant.state == "PREDICTED"
    assert data["prediction"]["K"] is None
    assert data["prediction"]["missing"] == "NO_VALID_ITEMS"


def test_an_unfinished_test_has_no_k_and_a_finished_one_keeps_it():
    from app.studies.followup import advance
    from app.timeutils import utc_now

    now = utc_now()
    answers = [dict(item="K01", text="LEFT JOIN"), dict(item="K02", text="NULL")]
    unfinished = SimpleNamespace(
        version=1, state="TEST", data={"deadline": now.isoformat(), "answers": answers}
    )
    assert advance(unfinished, now)
    assert unfinished.state == "PREDICTED"
    assert unfinished.data["prediction"] == dict(
        decision=None, missing="TIMEOUT_TEST", D=None, K=None, correct=None, valid=None
    )
    finished = SimpleNamespace(
        version=1, state="DIALOGUE", data={"deadline": now.isoformat(), "correct": 7, "valid": 10}
    )
    assert advance(finished, now)
    assert finished.data["prediction"]["K"] == 70
    assert finished.data["prediction"]["decision"] is None
    assert finished.data["prediction"]["missing"] == "TIMEOUT_DIALOGUE"
    empty = SimpleNamespace(
        version=1, state="DIALOGUE", data={"deadline": now.isoformat(), "correct": 0, "valid": 0}
    )
    assert advance(empty, now)
    assert empty.data["prediction"]["K"] is None


def test_a_closed_question_takes_only_one_of_its_options():
    from fastapi import HTTPException

    bank = template()
    protocol = SimpleNamespace(manifest={"bank": bank, "threshold": 70, "minutes": 15})
    participant = SimpleNamespace(state="TEST")
    data = {"arm": "A", "language": "ru", "answers": []}
    turn(data, "K05")
    for text in ("COUNT(w.id )", "count w.id", "5"):
        command = SimpleNamespace(
            text=text, turn_id=data["turn"], answer_method="TEXT", question_voice=None
        )
        with pytest.raises(HTTPException) as refused:
            answer(participant, data, command, protocol, "r")
        assert refused.value.status_code == 422
        assert refused.value.detail == {"code": "CHOICE_REQUIRED"}
    assert data["answers"] == [] and data["item"] == "K05"
    command = SimpleNamespace(
        text=" count(W.ID); ", turn_id=data["turn"], answer_method="TEXT", question_voice=None
    )
    answer(participant, data, command, protocol, "r")
    assert data["item"] == "K06" and len(data["answers"]) == 1


def test_the_control_work_is_not_part_of_the_lesson_or_the_exercises():
    bank = template()
    assert control_leaks(bank, EXERCISES) == []
    # The practical work copied into the lesson.
    bank["lesson"]["ru"] += " " + bank["items"]["P01"]["ru"]
    assert control_leaks(bank, EXERCISES) == ["P01/lesson.ru"]
    assert [(x["code"], x["item"]) for x in inspect_bank(bank)] == [("CONTROL_WORK_REUSED", "P01")]
    # An exercise on the tables of the day-30 work.
    exercises = deepcopy(EXERCISES)
    exercises["T"]["kk"] += " routes, trips"
    assert control_leaks(template(), exercises) == ["F01/exercises.T.kk"]
    # A SQL function in a prompt is not a table of the work.
    bank = template()
    bank["items"]["P01"]["ru"] += " Используйте count(l.id)."
    bank["items"]["P01"]["kk"] += " count(l.id) қолданыңыз."
    assert control_leaks(bank, EXERCISES) == []


def test_followup_effect_uses_assignment_and_reports_missing():
    from app.studies.analysis import recommendation_effect

    rows = [
        dict(
            arm=arm,
            practical=baseline,
            feedback=mode,
            used=False,
            repeat=baseline + int(mode == "TARGET") + int(arm == "C"),
        )
        for arm in "ABC"
        for baseline in (1, 2, 3)
        for mode in ("GENERAL", "TARGET")
    ]
    rows.append(dict(arm="A", practical=2, feedback="TARGET", repeat=None))
    result = recommendation_effect(rows)
    assert result["assigned"] == 19 and result["complete"] == 18
    assert result["by_assignment"]["TARGET"]["missing"] == 1
    assert result["effect_points"] == pytest.approx(1)
    assert result["ci95"] == pytest.approx([1, 1])
