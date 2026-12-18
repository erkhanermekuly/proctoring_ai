from types import SimpleNamespace

import pytest

from app.studies.api import answer, turn
from app.studies.bank import coverage, template


@pytest.mark.parametrize("valid_count, expected", [(10, 70), (0, None)])
def test_versioned_knowledge_set(valid_count, expected):
    bank = template()
    for index in range(1, 11):
        code = f"K{index:02}"
        bank["items"][code] = dict(
            bank["items"]["K01"],
            ru=f"Question {index}",
            kk=f"Task {index}",
            family=code,
            key=str(index),
            purpose="KNOWLEDGE",
            version="fixture-1",
            valid=index <= valid_count,
        )
    assert coverage(bank) == {"missing_slots": [], "duplicate_items": []}
    protocol = SimpleNamespace(manifest={"bank": bank, "threshold": 65})
    participant = SimpleNamespace(state="TEST")
    data = {"arm": "A", "answers": []}
    turn(data, "K01")
    for index in range(1, 11):
        assert participant.state == "TEST"
        assert data["item"] == f"K{index:02}"
        command = SimpleNamespace(text=str(index) if index <= 7 else "wrong", turn_id=data["turn"])
        answer(participant, data, command, protocol, str(index))
    assert participant.state == "PREDICTED"
    assert data["prediction"]["valid"] == valid_count
    assert data["prediction"]["K"] == expected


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


def test_client_proposal_must_match_next_permitted_item():
    from fastapi import HTTPException

    from app.studies.api import BranchProposal

    data = dict(arm="C", item="E01", turn="turn-1", language="ru", answers=[], local_dialogue=True)
    participant = SimpleNamespace(state="DIALOGUE")
    protocol = SimpleNamespace(manifest={"bank": template()})
    command = SimpleNamespace(
        text="synthetic",
        turn_id="turn-1",
        answer_method="TEXT",
        branch=BranchProposal(
            version="local-dialogue-1", label="MULTIPLICITY_ERROR", next_item="T02"
        ),
    )
    with pytest.raises(HTTPException) as rejected:
        answer(participant, data, command, protocol, "receipt")
    assert rejected.value.status_code == 409 and not data["answers"]
    from datetime import timedelta

    from app.timeutils import utc_now

    data["deadline"] = (utc_now() + timedelta(minutes=2)).isoformat()
    command.branch.next_item = "A02"
    answer(participant, data, command, protocol, "receipt")
    assert data["item"] == "A02"
