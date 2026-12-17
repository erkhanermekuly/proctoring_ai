"""Чистые правила канонических форматов: сравнение ответов никогда не бросает исключений."""

from types import SimpleNamespace

import pytest

from app.grading import is_blank, values_equal
from app.question_rules import normalize_tags, question_problems


def question(question_type: str, correct, content=None, options=3):  # noqa: ANN001, ANN201
    return SimpleNamespace(
        question_type=question_type,
        correct_answer_json=correct,
        content_json=content,
        options=[SimpleNamespace(id=f"o{index}", position=index) for index in range(options)],
    )


@pytest.mark.parametrize(
    "value",
    [None, 1, True, 3.5, "x", [], [[0], [2]], {"a": 1}, [None], ["o1", ["o2"]], {"o0": [1]}, "∞"],
)
@pytest.mark.parametrize(
    "item",
    [
        question("SINGLE_CHOICE", 1),
        question("MULTIPLE_CHOICE", [0, 2]),
        question("ORDERING", [2, 0, 1]),
        question("MATCHING", [1, 0, 2], {"targets": ["a", "b", "c"]}),
        question("TRUE_FALSE", True, options=0),
        question("NUMERIC", 3.14, {"tolerance": 0.01}, options=0),
        question("FILL_IN_THE_BLANK", ["H2O", "вода"], {"case_sensitive": False}, options=0),
        question("SINGLE_CHOICE", "broken"),
        question("MATCHING", {"legacy": "dict"}, {"targets": "oops"}),
        question("NUMERIC", "NaN", {"tolerance": "x"}, options=0),
    ],
)
def test_malformed_values_are_simply_wrong(item, value) -> None:  # noqa: ANN001
    assert values_equal(item, value) in {True, False}


def test_canonical_answers_match() -> None:
    assert values_equal(question("SINGLE_CHOICE", 1), "o1")
    assert not values_equal(question("SINGLE_CHOICE", 1), 1)
    assert values_equal(question("MULTIPLE_CHOICE", [0, 2]), ["o2", "o0"])
    assert not values_equal(question("MULTIPLE_CHOICE", [0, 2]), ["o2", "o0", "o1"])
    assert values_equal(question("ORDERING", [2, 0, 1]), ["o2", "o0", "o1"])
    assert not values_equal(question("ORDERING", [2, 0, 1]), ["o0", "o1", "o2"])
    matching = question("MATCHING", [1, 0, 2], {"targets": ["a", "b", "c"]})
    assert values_equal(matching, {"o0": 1, "o1": 0, "o2": 2})
    assert not values_equal(matching, {"o0": 1, "o1": 0})
    assert not values_equal(matching, {"o0": True, "o1": 0, "o2": 2})
    assert values_equal(question("TRUE_FALSE", False, options=0), False)
    assert not values_equal(question("TRUE_FALSE", False, options=0), 0)
    numeric = question("NUMERIC", 3.14, {"tolerance": 0.01}, options=0)
    assert values_equal(numeric, 3.15) and values_equal(numeric, "3,13")
    assert not values_equal(numeric, 3.16) and not values_equal(numeric, True)
    fill = question("FILL_IN_THE_BLANK", ["H2O", "вода"], {"case_sensitive": False}, options=0)
    assert values_equal(fill, "  ВОДА ")
    strict = question("FILL_IN_THE_BLANK", "H2O", {"case_sensitive": True}, options=0)
    assert not values_equal(strict, "h2o")


def test_blank_answers() -> None:
    assert all(is_blank(value) for value in (None, "", "  ", [], {}))
    assert not any(is_blank(value) for value in (0, False, "a", [0], {"a": 1}))


def test_question_problems_and_tags() -> None:
    assert question_problems("SINGLE_CHOICE", ["a", "b"], None, 0) == []
    assert question_problems("ESSAY", [], {"placeholder": "300 words"}, None) == []
    assert {item["code"] for item in question_problems("NOPE", [], None, None)} == {"TYPE_UNKNOWN"}
    assert normalize_tags([" A ", "a", "", "b"]) == ["A", "b"]
