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
