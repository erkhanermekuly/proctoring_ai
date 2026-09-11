"""Оценивание всех типов вопросов (ТЗ §11)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.models.exam import GradingStatus, QuestionType
from app.services.grading import grade, public_config


def q(qtype, config=None, options=()):
    opts = [SimpleNamespace(id=f"o{i}", text=t, is_correct=c, order_index=i) for i, (t, c) in enumerate(options)]
    return SimpleNamespace(question_type=qtype, config=config or {}, options=opts)


def test_single_and_true_false():
    question = q(QuestionType.SINGLE_CHOICE, options=[("A", True), ("B", False)])
    assert grade(question, {"option_id": "o0"}, 2).score == 2
    assert grade(question, {"option_id": "o1"}, 2).score == 0
    assert grade(q(QuestionType.TRUE_FALSE, options=[("Верно", False), ("Неверно", True)]), {"option_id": "o1"}, 1).score == 1


def test_multiple_partial_credit_not_below_zero():
    question = q(QuestionType.MULTIPLE_CHOICE, options=[("A", True), ("B", True), ("C", False), ("D", False)])
    assert grade(question, {"option_ids": ["o0", "o1"]}, 4).score == 4
    assert grade(question, {"option_ids": ["o0"]}, 4).score == 2
    assert grade(question, {"option_ids": ["o0", "o2"]}, 4).score == 0
    assert grade(question, {"option_ids": ["o2", "o3"]}, 4).score == 0


def test_numeric_tolerance_and_short_text():
    assert grade(q(QuestionType.NUMERIC, {"answer": 3.14, "tolerance": 0.01}), {"value": "3,145"}, 1).score == 1
    assert grade(q(QuestionType.NUMERIC, {"answer": 3.14, "tolerance": 0.001}), {"value": "3.2"}, 1).score == 0
    assert grade(q(QuestionType.SHORT_TEXT, {"accepted_answers": ["UTC", "Coordinated Universal Time"]}), {"text": "utc"}, 1).score == 1
    r = grade(q(QuestionType.SHORT_TEXT, {}), {"text": "что-то"}, 1)
    assert r.status == GradingStatus.PENDING_MANUAL and r.score is None


def test_matching_ordering_fill():
    m = q(QuestionType.MATCHING, {"pairs": [{"left": "a", "right": "1"}, {"left": "b", "right": "2"}, {"left": "c", "right": "3"}]})
    assert grade(m, {"matches": {"0": 0, "1": 1, "2": 2}}, 3).score == 3
    assert grade(m, {"matches": {"0": 0, "1": 2, "2": 1}}, 3).score == 1
    o = q(QuestionType.ORDERING, {"items": ["x", "y", "z"]})
    assert grade(o, {"order": [0, 1, 2]}, 3).score == 3
    assert grade(o, {"order": [0, 2, 1]}, 3).score == 1
    assert grade(o, {"order": [0, 2]}, 3).score == 0
    f = q(QuestionType.FILL_IN_THE_BLANK, {"blanks": [{"key": "b1", "accepted": ["Balanced"]}, {"key": "b2", "accepted": ["Strict"]}]})
    assert grade(f, {"blanks": {"b1": "balanced", "b2": "low"}}, 2).score == 1


def test_manual_types_and_empty():
    assert grade(q(QuestionType.ESSAY, {}), {"text": "эссе"}, 5).status == GradingStatus.PENDING_MANUAL
    assert grade(q(QuestionType.FILE_UPLOAD, {}), {"media_id": "m"}, 5).status == GradingStatus.PENDING_MANUAL
    assert grade(q(QuestionType.ESSAY, {}), {}, 5).score == 0.0
    assert grade(q(QuestionType.SINGLE_CHOICE, options=[("A", True)]), None, 1).score == 0.0


def test_public_config_hides_answers():
    m = q(QuestionType.MATCHING, {"pairs": [{"left": "a", "right": "1"}, {"left": "b", "right": "2"}]})
    pc = public_config(m, [1, 0])
    assert pc["left"] == ["a", "b"] and [r["index"] for r in pc["right"]] == [1, 0]
    f = q(QuestionType.FILL_IN_THE_BLANK, {"blanks": [{"key": "b1", "accepted": ["X"]}]})
    assert public_config(f, None) == {"blanks": ["b1"], "case_sensitive": False}
    assert "accepted" not in str(public_config(q(QuestionType.SHORT_TEXT, {"accepted_answers": ["s"]}), None))
    _ = pytest
