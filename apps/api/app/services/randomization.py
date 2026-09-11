"""Рандомизация экзамена (ТЗ §8, §11): random selection по секциям, random order вопросов и вариантов.

Seed детерминирован по session.id — snapshot воспроизводим (научная оценка, ADR-007) и не зависит от клиента.
"""

from __future__ import annotations

import hashlib
import random
from typing import Any

from ..models.exam import Exam, ExamSection, Question, QuestionType

SHUFFLED_OPTION_TYPES = {QuestionType.SINGLE_CHOICE, QuestionType.MULTIPLE_CHOICE}


def seed_for(session_id: str, salt: str = "") -> int:
    digest = hashlib.sha256(f"{session_id}:{salt}".encode()).digest()
    return int.from_bytes(digest[:8], "big")


def rng_for(session_id: str, salt: str = "") -> random.Random:
    return random.Random(seed_for(session_id, salt))


def _shuffled(rng: random.Random, items: list[Any], *, avoid_identity: bool = False) -> list[Any]:
    out = list(items)
    if len(out) < 2:
        return out
    rng.shuffle(out)
    if avoid_identity and out == list(items):
        # для ordering исходный порядок раскрывает правильный ответ — сдвигаем циклически
        out = out[1:] + out[:1]
    return out


def section_points(section: ExamSection, question: Question, points: float | None) -> float:
    if points is not None:
        return float(points)
    if section.points_override is not None:
        return float(section.points_override)
    return float(question.default_points or 1.0)


def select_section_questions(section: ExamSection, rng: random.Random, *, shuffle_default: bool) -> list[tuple[Question, float]]:
    """Random selection (random_count из вопросов секции) и random order внутри секции."""
    candidates = [sq for sq in section.questions if sq.question is not None and sq.question.is_active]
    candidates.sort(key=lambda sq: sq.order_index)
    if section.random_count and 0 < section.random_count < len(candidates):
        chosen = rng.sample(candidates, section.random_count)
        # random selection сохраняет исходный порядок, если shuffle отключён
        chosen.sort(key=lambda sq: sq.order_index)
        candidates = chosen
    shuffle = section.shuffle_questions if section.shuffle_questions is not None else shuffle_default
    if shuffle:
        candidates = _shuffled(rng, candidates)
    return [(sq.question, section_points(section, sq.question, sq.points)) for sq in candidates]


def option_order_for(question: Question, rng: random.Random, *, shuffle_options: bool) -> list[Any] | None:
    """Порядок предъявления вариантов: id вариантов (choice), индексы правых элементов (matching), индексы items (ordering)."""
    qt = question.question_type
    cfg = question.config or {}
    if qt in SHUFFLED_OPTION_TYPES:
        ids = [o.id for o in sorted(question.options, key=lambda o: o.order_index)]
        return _shuffled(rng, ids) if shuffle_options else ids
    if qt == QuestionType.TRUE_FALSE:
        return [o.id for o in sorted(question.options, key=lambda o: o.order_index)] or None
    if qt == QuestionType.MATCHING:
        pairs = cfg.get("pairs") or []
        return _shuffled(rng, list(range(len(pairs))), avoid_identity=len(pairs) > 1)
    if qt == QuestionType.ORDERING:
        items = cfg.get("items") or []
        return _shuffled(rng, list(range(len(items))), avoid_identity=len(items) > 1)
    return None


def build_snapshot(exam: Exam, session_id: str) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Формирует question_order и option_orders сессии. Детерминировано по session_id."""
    rng = rng_for(session_id, "questions")
    order: list[dict[str, Any]] = []
    option_orders: dict[str, Any] = {}
    position = 0
    for section in sorted(exam.sections, key=lambda s: s.order_index):
        for question, points in select_section_questions(section, rng, shuffle_default=exam.shuffle_questions):
            position += 1
            order.append({"question_id": question.id, "section_id": section.id, "points": points, "position": position})
            opt = option_order_for(question, rng_for(session_id, f"options:{question.id}"), shuffle_options=exam.shuffle_options)
            if opt is not None:
                option_orders[question.id] = opt
    return order, option_orders
