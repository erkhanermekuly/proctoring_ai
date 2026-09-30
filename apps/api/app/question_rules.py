"""Канонические форматы вопросов (docs/api/contracts.md, «Канонические форматы ответов»).

Автор хранит ``correct_answer`` в позициях вариантов (``AnswerOption.position``), студент
отвечает id вариантов; сопоставление выполняет ``app.grading``. Здесь — проверка того, что
вопрос вообще можно оценить: при создании, изменении, импорте и перед публикацией экзамена.
Проблемы возвращаются списком ``{"field", "code", "message", ...}``; эндпоинты отдают их в
``422 QUESTION_INVALID`` (``errors``), клиент переводит ``code``.
"""

import math
from typing import Any

from app.models import QuestionType

# Варианты — это выбираемые элементы (для MATCHING — левый столбец).
OPTION_TYPES = frozenset(
    {
        QuestionType.SINGLE_CHOICE,
        QuestionType.MULTIPLE_CHOICE,
        QuestionType.MATCHING,
        QuestionType.ORDERING,
    }
)
# Всегда проверяются вручную: ответ не с чем сравнить автоматически.
MANUAL_TYPES = frozenset({QuestionType.ESSAY, QuestionType.IMAGE_FILE})
# Краткий ответ: с эталонными ответами оценивается автоматически (как FILL_IN_THE_BLANK),
# без них — вручную. Эталон задаётся при создании вопроса, пока вопрос не используется.
OPTIONAL_KEY_TYPES = frozenset({QuestionType.SHORT_TEXT})
AUTO_TYPES = frozenset(set(QuestionType) - MANUAL_TYPES - OPTIONAL_KEY_TYPES)
MAX_OPTIONS = 100
MAX_TARGETS = 100
MAX_ALTERNATIVES = 50

Problem = dict[str, Any]


def is_int(value: object) -> bool:
    """int, но не bool (``True == 1`` в Python)."""
    return isinstance(value, int) and not isinstance(value, bool)


def is_number(value: object) -> bool:
    return (
        isinstance(value, int | float)
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def problem(field: str, code: str, message: str, **extra: Any) -> Problem:
    return {"field": field, "code": code, "message": message, **extra}


def has_text_key(correct: object) -> bool:
    """Есть ли у текстового вопроса хотя бы один непустой эталонный ответ."""
    alternatives = [correct] if isinstance(correct, str) else correct
    return isinstance(alternatives, list) and any(
        isinstance(item, str) and item.strip() for item in alternatives
    )


def is_manually_graded(question_type: str, correct_answer: object) -> bool:
    """Нужна ли ручная проверка ответов на вопрос (с учётом эталона краткого ответа)."""
    if question_type in MANUAL_TYPES:
        return True
    if question_type in OPTIONAL_KEY_TYPES:
        return not has_text_key(correct_answer)
    return False


def _positions(
    value: object, count: int, *, field: str = "correct_answer"
) -> tuple[list[int], list[Problem]]:
    """Список позиций вариантов без повторов в диапазоне [0, count)."""
    if not isinstance(value, list) or not all(is_int(item) for item in value):
        return [], [problem(field, "CORRECT_TYPE", "A list of option positions is expected")]
    problems: list[Problem] = []
    out_of_range = [item for item in value if not 0 <= item < count]
    if out_of_range:
        problems.append(
            problem(
                field,
                "POSITION_OUT_OF_RANGE",
                "Option position is out of range",
                positions=out_of_range,
                option_count=count,
            )
        )
    if len(set(value)) != len(value):
        problems.append(problem(field, "POSITION_DUPLICATE", "Option positions must be unique"))
    return list(value), problems


def _targets(content: dict[str, Any]) -> tuple[list[str], list[Problem]]:
    raw = content.get("targets")
    if (
        not isinstance(raw, list)
        or len(raw) < 2
        or len(raw) > MAX_TARGETS
        or not all(isinstance(item, str) and item.strip() for item in raw)
    ):
        return [], [
            problem(
                "content.targets",
                "TARGETS_REQUIRED",
                f"MATCHING needs content.targets: 2..{MAX_TARGETS} non-empty strings",
            )
        ]
    if len({item.strip().casefold() for item in raw}) != len(raw):
        return list(raw), [
            problem("content.targets", "TARGET_DUPLICATE", "Matching targets must be unique")
        ]
    return list(raw), []


def _option_problems(question_type: str, option_texts: list[str]) -> list[Problem]:
    count = len(option_texts)
    if question_type in OPTION_TYPES:
        problems: list[Problem] = []
        if count < 2 or count > MAX_OPTIONS:
            problems.append(
                problem(
                    "options",
                    "OPTIONS_REQUIRED",
                    f"This question type needs 2..{MAX_OPTIONS} options",
                    option_count=count,
                )
            )
        normalized = [text.strip().casefold() for text in option_texts]
        if any(not text for text in normalized):
            problems.append(problem("options", "OPTION_EMPTY", "Option text must not be empty"))
        elif len(set(normalized)) != len(normalized):
            problems.append(problem("options", "OPTION_DUPLICATE", "Options must be unique"))
        return problems
    if count:
        return [problem("options", "OPTIONS_NOT_ALLOWED", "This question type has no options")]
    return []


def _correct_answer_problems(
    question_type: str, option_count: int, content: dict[str, Any], correct: Any
) -> list[Problem]:
    field = "correct_answer"
    if question_type in MANUAL_TYPES:
        if correct is not None:
            return [
                problem(
                    field,
                    "CORRECT_NOT_ALLOWED",
                    "Manually graded questions have no correct answer",
                )
            ]
        return []
    if question_type in OPTIONAL_KEY_TYPES:
        # Без эталона — ручная проверка; с эталоном — те же правила, что у FILL_IN_THE_BLANK.
        return [] if correct is None else _alternatives_problems(correct)
    if correct is None:
        return [problem(field, "CORRECT_REQUIRED", "A correct answer is required")]
    if question_type == QuestionType.SINGLE_CHOICE:
        if not is_int(correct):
            return [
                problem(field, "CORRECT_TYPE", "The position of the correct option is expected")
            ]
        if not 0 <= correct < option_count:
            return [
                problem(
                    field,
                    "POSITION_OUT_OF_RANGE",
                    "Option position is out of range",
                    positions=[correct],
                    option_count=option_count,
                )
            ]
        return []
    if question_type == QuestionType.MULTIPLE_CHOICE:
        positions, problems = _positions(correct, option_count)
        if not problems and not positions:
            problems.append(problem(field, "CORRECT_REQUIRED", "Mark at least one correct option"))
        return problems
    if question_type == QuestionType.ORDERING:
        positions, problems = _positions(correct, option_count)
        if not problems and sorted(positions) != list(range(option_count)):
            problems.append(
                problem(field, "ORDER_INCOMPLETE", "The order must contain every option once")
            )
        return problems
    if question_type == QuestionType.MATCHING:
        targets, problems = _targets(content)
        if not isinstance(correct, list) or not all(is_int(item) for item in correct):
            return [
                *problems,
                problem(
                    field, "CORRECT_TYPE", "A list of target indexes per left item is expected"
                ),
            ]
        if len(correct) != option_count:
            problems.append(
                problem(
                    field,
                    "MATCHING_LENGTH",
                    "Every left item needs exactly one target",
                    expected=option_count,
                )
            )
        if targets:
            wrong = [item for item in correct if not 0 <= item < len(targets)]
            if wrong:
                problems.append(
                    problem(
                        field,
                        "TARGET_OUT_OF_RANGE",
                        "Target index is out of range",
                        targets=wrong,
                        target_count=len(targets),
                    )
                )
        return problems
    if question_type == QuestionType.TRUE_FALSE:
        if not isinstance(correct, bool):
            return [problem(field, "CORRECT_TYPE", "true or false is expected")]
        return []
    if question_type == QuestionType.NUMERIC:
        if not is_number(correct):
            return [problem(field, "CORRECT_TYPE", "A finite number is expected")]
        return []
    if question_type == QuestionType.FILL_IN_THE_BLANK:
        return _alternatives_problems(correct)
    return [problem("question_type", "TYPE_UNKNOWN", "Unknown question type")]


def _alternatives_problems(correct: Any) -> list[Problem]:
    """Эталонные ответы текстового вопроса: строка или список 1..50 непустых строк."""
    alternatives = [correct] if isinstance(correct, str) else correct
    if (
        not isinstance(alternatives, list)
        or not alternatives
        or len(alternatives) > MAX_ALTERNATIVES
        or not all(isinstance(item, str) and item.strip() for item in alternatives)
    ):
        return [
            problem(
                "correct_answer",
                "CORRECT_TYPE",
                f"A non-empty string or a list of 1..{MAX_ALTERNATIVES} strings is expected",
            )
        ]
    return []


def _content_problems(question_type: str, content: dict[str, Any]) -> list[Problem]:
    problems: list[Problem] = []
    if "tolerance" in content and (
        question_type != QuestionType.NUMERIC
        or not is_number(content["tolerance"])
        or content["tolerance"] < 0
    ):
        problems.append(
            problem("content.tolerance", "TOLERANCE_INVALID", "Tolerance must be a number ≥ 0")
        )
    if "case_sensitive" in content and not isinstance(content["case_sensitive"], bool):
        problems.append(
            problem("content.case_sensitive", "CASE_SENSITIVE_INVALID", "true or false expected")
        )
    if "targets" in content and question_type != QuestionType.MATCHING:
        problems.append(
            problem(
                "content.targets", "TARGETS_NOT_ALLOWED", "Only MATCHING questions have targets"
            )
        )
    return problems


def question_problems(
    question_type: str,
    option_texts: list[str],
    content: dict[str, Any] | None,
    correct_answer: Any,
) -> list[Problem]:
    """Все проблемы вопроса; пустой список — вопрос корректен и может быть оценён."""
    if question_type not in {item.value for item in QuestionType}:
        return [problem("question_type", "TYPE_UNKNOWN", "Unknown question type")]
    content = content or {}
    if not isinstance(content, dict):
        return [problem("content", "CONTENT_TYPE", "content must be an object")]
    return [
        *_option_problems(question_type, option_texts),
        *_content_problems(question_type, content),
        *_correct_answer_problems(question_type, len(option_texts), content, correct_answer),
    ]


def normalize_tags(tags: list[str]) -> list[str]:
    """Теги без пробелов по краям и повторов (порядок автора сохраняется)."""
    seen: set[str] = set()
    result: list[str] = []
    for tag in tags:
        value = tag.strip()
        key = value.casefold()
        if value and key not in seen:
            seen.add(key)
            result.append(value)
    return result
