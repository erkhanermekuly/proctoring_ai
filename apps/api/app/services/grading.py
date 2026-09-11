"""Оценивание ответов (ТЗ §11): автоматическое для закрытых типов, ручное для открытых."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from ..models.exam import GradingStatus, Question, QuestionType


@dataclass
class GradeResult:
    score: float | None
    status: GradingStatus
    detail: dict[str, Any]


def _norm(s: Any, case_sensitive: bool = False) -> str:
    t = re.sub(r"\s+", " ", str(s if s is not None else "")).strip()
    return t if case_sensitive else t.casefold()


def _clip(x: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return max(lo, min(hi, x))


def correct_answer_for(question: Question) -> dict[str, Any]:
    """Правильный ответ (показывается студенту только по политике результатов)."""
    qt = question.question_type
    cfg = question.config or {}
    if qt in (QuestionType.SINGLE_CHOICE, QuestionType.TRUE_FALSE):
        ids = [o.id for o in question.options if o.is_correct]
        return {"option_id": ids[0] if ids else None}
    if qt == QuestionType.MULTIPLE_CHOICE:
        return {"option_ids": [o.id for o in question.options if o.is_correct]}
    if qt == QuestionType.NUMERIC:
        return {"value": cfg.get("answer"), "tolerance": cfg.get("tolerance", 0)}
    if qt == QuestionType.SHORT_TEXT:
        return {"accepted": cfg.get("accepted_answers")}
    if qt == QuestionType.MATCHING:
        return {"pairs": cfg.get("pairs")}
    if qt == QuestionType.ORDERING:
        return {"order": cfg.get("items")}
    if qt == QuestionType.FILL_IN_THE_BLANK:
        return {"blanks": {b["key"]: b.get("accepted") for b in cfg.get("blanks", [])}}
    return {}


def grade(question: Question, answer: dict[str, Any] | None, max_points: float) -> GradeResult:
    """Возвращает балл (0..max_points) или статус PENDING_MANUAL."""
    qt = question.question_type
    cfg = question.config or {}
    a = answer or {}
    if not a or all(v in (None, "", [], {}) for v in a.values()):
        if qt in (QuestionType.ESSAY, QuestionType.FILE_UPLOAD):
            return GradeResult(0.0, GradingStatus.AUTO_GRADED, {"reason": "empty"})
        return GradeResult(0.0, GradingStatus.AUTO_GRADED, {"reason": "empty"})

    if qt in (QuestionType.SINGLE_CHOICE, QuestionType.TRUE_FALSE):
        correct = {o.id for o in question.options if o.is_correct}
        chosen = a.get("option_id")
        ok = chosen in correct
        return GradeResult(max_points if ok else 0.0, GradingStatus.AUTO_GRADED, {"correct": ok})

    if qt == QuestionType.MULTIPLE_CHOICE:
        correct = {o.id for o in question.options if o.is_correct}
        chosen = set(a.get("option_ids") or [])
        if not correct:
            return GradeResult(0.0, GradingStatus.AUTO_GRADED, {"correct": False})
        hits = len(chosen & correct)
        wrong = len(chosen - correct)
        ratio = _clip((hits - wrong) / len(correct))  # partial credit со штрафом, не ниже 0
        return GradeResult(round(max_points * ratio, 4), GradingStatus.AUTO_GRADED, {"hits": hits, "wrong": wrong, "ratio": ratio})

    if qt == QuestionType.NUMERIC:
        try:
            value = float(str(a.get("value")).replace(",", "."))
        except (TypeError, ValueError):
            return GradeResult(0.0, GradingStatus.AUTO_GRADED, {"correct": False, "reason": "not_a_number"})
        target = float(cfg.get("answer"))
        tol = float(cfg.get("tolerance", 0) or 0)
        ok = abs(value - target) <= tol + 1e-9
        return GradeResult(max_points if ok else 0.0, GradingStatus.AUTO_GRADED, {"correct": ok})

    if qt == QuestionType.SHORT_TEXT:
        accepted = cfg.get("accepted_answers")
        if not accepted:
            return GradeResult(None, GradingStatus.PENDING_MANUAL, {"reason": "manual"})
        cs = bool(cfg.get("case_sensitive", False))
        given = _norm(a.get("text"), cs)
        ok = any(given == _norm(x, cs) for x in accepted)
        return GradeResult(max_points if ok else 0.0, GradingStatus.AUTO_GRADED, {"correct": ok})

    if qt == QuestionType.MATCHING:
        pairs = cfg.get("pairs") or []
        if not pairs:
            return GradeResult(0.0, GradingStatus.AUTO_GRADED, {"correct": False})
        given = a.get("matches") or {}  # {left_index: right_index}
        hits = 0
        for i, _p in enumerate(pairs):
            try:
                if int(given.get(str(i), given.get(i, -1))) == i:
                    hits += 1
            except (TypeError, ValueError):
                continue
        ratio = hits / len(pairs)
        return GradeResult(round(max_points * ratio, 4), GradingStatus.AUTO_GRADED, {"hits": hits, "total": len(pairs), "ratio": ratio})

    if qt == QuestionType.ORDERING:
        items = cfg.get("items") or []
        order = a.get("order") or []  # список индексов исходных items в выбранном порядке
        if not items or len(order) != len(items):
            return GradeResult(0.0, GradingStatus.AUTO_GRADED, {"correct": False, "reason": "incomplete"})
        try:
            order_i = [int(x) for x in order]
        except (TypeError, ValueError):
            return GradeResult(0.0, GradingStatus.AUTO_GRADED, {"correct": False})
        if order_i == list(range(len(items))):
            return GradeResult(max_points, GradingStatus.AUTO_GRADED, {"correct": True})
        hits = sum(1 for pos, idx in enumerate(order_i) if idx == pos)
        ratio = hits / len(items)
        return GradeResult(round(max_points * ratio, 4), GradingStatus.AUTO_GRADED, {"correct": False, "hits": hits, "ratio": ratio})

    if qt == QuestionType.FILL_IN_THE_BLANK:
        blanks = cfg.get("blanks") or []
        if not blanks:
            return GradeResult(0.0, GradingStatus.AUTO_GRADED, {"correct": False})
        cs = bool(cfg.get("case_sensitive", False))
        given = a.get("blanks") or {}
        hits = 0
        for b in blanks:
            g = _norm(given.get(b["key"]), cs)
            if any(g == _norm(x, cs) for x in b.get("accepted", [])):
                hits += 1
        ratio = hits / len(blanks)
        return GradeResult(round(max_points * ratio, 4), GradingStatus.AUTO_GRADED, {"hits": hits, "total": len(blanks), "ratio": ratio})

    # essay, file_upload — ручная проверка
    return GradeResult(None, GradingStatus.PENDING_MANUAL, {"reason": "manual"})


def public_config(question: Question, option_order: list[Any] | None) -> dict[str, Any]:
    """Публичная часть конфигурации вопроса для студента (без правильных ответов)."""
    qt = question.question_type
    cfg = question.config or {}
    if qt == QuestionType.MATCHING:
        pairs = cfg.get("pairs") or []
        lefts = [p["left"] for p in pairs]
        rights = [p["right"] for p in pairs]
        order = option_order or list(range(len(rights)))
        return {"left": lefts, "right": [{"index": i, "text": rights[i]} for i in order if i < len(rights)]}
    if qt == QuestionType.ORDERING:
        items = cfg.get("items") or []
        order = option_order or list(range(len(items)))
        return {"items": [{"index": i, "text": items[i]} for i in order if i < len(items)]}
    if qt == QuestionType.FILL_IN_THE_BLANK:
        return {"blanks": [b["key"] for b in cfg.get("blanks", [])], "case_sensitive": bool(cfg.get("case_sensitive", False))}
    if qt == QuestionType.FILE_UPLOAD:
        return {"allowed_extensions": cfg.get("allowed_extensions", []), "max_size_mb": cfg.get("max_size_mb", 10)}
    if qt == QuestionType.ESSAY:
        return {"min_words": cfg.get("min_words")}
    if qt == QuestionType.NUMERIC:
        return {"unit": cfg.get("unit")}
    if qt == QuestionType.SHORT_TEXT:
        return {"max_length": cfg.get("max_length", 500)}
    return {}
