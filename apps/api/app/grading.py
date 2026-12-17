"""Оценивание ответов: используется при submit студента, завершении проктором и worker'ом.

Форматы — docs/api/contracts.md, «Канонические форматы ответов»: студент отвечает id
вариантов, автор хранит позиции (``AnswerOption.position``). Любое значение неверной формы
(старые данные, ручные запросы) оценивается как неверное и никогда не роняет submit или
пакетное автозавершение.
"""

from datetime import datetime
from decimal import Decimal, InvalidOperation
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    ExamQuestion,
    ExamSession,
    GradingStatus,
    Question,
    QuestionType,
    StudentAnswer,
)
from app.question_rules import is_int, is_manually_graded, is_number
from app.timeutils import utc_now


def requires_manual_grading(question: Question) -> bool:
    """ESSAY, IMAGE_FILE и SHORT_TEXT без эталонных ответов проверяет человек."""
    return is_manually_graded(question.question_type, question.correct_answer_json)


def question_points(exam_question: ExamQuestion, question: Question) -> Decimal:
    override = exam_question.points_override
    # ``points_override or points`` трактовал 0 как «нет переопределения».
    return Decimal(str(question.points if override is None else override))


def option_positions(question: Question) -> dict[str, int]:
    return {option.id: option.position for option in question.options}


def _position_list(positions: dict[str, int], value: object) -> list[int] | None:
    """Позиции для списка id вариантов; None — если форма неверна или id чужой."""
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        return None
    result = [positions.get(item) for item in value]
    if any(item is None for item in result):
        return None
    return [int(item) for item in result if item is not None]


def _decimal(value: object) -> Decimal | None:
    if is_number(value):
        number = Decimal(str(value))
    elif isinstance(value, str) and value.strip():
        try:
            number = Decimal(value.strip().replace(",", "."))
        except InvalidOperation:
            return None
    else:
        return None
    return number if number.is_finite() else None


def _normalize_text(value: str, case_sensitive: bool) -> str:
    text = value.strip()
    return text if case_sensitive else text.casefold()


def _values_equal(question: Question, value: Any) -> bool:
    expected = question.correct_answer_json
    content = question.content_json if isinstance(question.content_json, dict) else {}
    question_type = question.question_type
    if question_type == QuestionType.SINGLE_CHOICE:
        if not isinstance(value, str) or not is_int(expected):
            return False
        return option_positions(question).get(value) == expected
    if question_type == QuestionType.MULTIPLE_CHOICE:
        chosen = _position_list(option_positions(question), value)
        if chosen is None or not isinstance(expected, list):
            return False
        if not all(is_int(item) for item in expected):
            return False
        return set(chosen) == set(expected)
    if question_type == QuestionType.ORDERING:
        order = _position_list(option_positions(question), value)
        if order is None or not isinstance(expected, list):
            return False
        return order == expected
    if question_type == QuestionType.MATCHING:
        if not isinstance(value, dict) or not isinstance(expected, list):
            return False
        positions = option_positions(question)
        if set(value) - set(positions):
            return False
        for option_id, position in positions.items():
            chosen = value.get(option_id)
            if not is_int(chosen) or not 0 <= position < len(expected):
                return False
            if chosen != expected[position]:
                return False
        return True
    if question_type == QuestionType.TRUE_FALSE:
        return isinstance(value, bool) and isinstance(expected, bool) and value is expected
    if question_type == QuestionType.NUMERIC:
        actual = _decimal(value)
        target = _decimal(expected)
        tolerance = _decimal(content.get("tolerance", 0)) or Decimal("0")
        if actual is None or target is None:
            return False
        return abs(actual - target) <= abs(tolerance)
    if question_type in {QuestionType.FILL_IN_THE_BLANK, QuestionType.SHORT_TEXT}:
        if not isinstance(value, str):
            return False
        alternatives = [expected] if isinstance(expected, str) else expected
        if not isinstance(alternatives, list):
            return False
        case_sensitive = content.get("case_sensitive") is True
        actual_text = _normalize_text(value, case_sensitive)
        return any(
            isinstance(item, str) and actual_text == _normalize_text(item, case_sensitive)
            for item in alternatives
        )
    return False


def values_equal(question: Question, value: Any) -> bool:
    """Верен ли ответ закрытого вопроса. Никогда не бросает исключений."""
    try:
        return _values_equal(question, value)
    except (TypeError, ValueError, ArithmeticError, AttributeError, KeyError):
        return False


def is_blank(value: Any) -> bool:
    """Пустой ответ: оценивается нулём без ручной проверки."""
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, list | dict):
        return not value
    return False


def selected_ids(session: ExamSession) -> set[str] | None:
    """Вопросы попытки при случайной выборке; None — все вопросы экзамена."""
    selected = session.selected_question_ids
    if isinstance(selected, list) and selected:
        return {str(item) for item in selected}
    return None


async def session_question_rows(
    db: AsyncSession, session: ExamSession
) -> list[tuple[Question, ExamQuestion]]:
    """Вопросы, выданные в этой попытке, в порядке экзамена."""
    rows = (
        await db.execute(
            select(Question, ExamQuestion)
            .join(ExamQuestion, ExamQuestion.question_id == Question.id)
            .where(ExamQuestion.exam_id == session.exam_id)
            .order_by(ExamQuestion.position)
        )
    ).all()
    selected = selected_ids(session)
    return [
        (question, exam_question)
        for question, exam_question in rows
        if selected is None or question.id in selected
    ]


def auto_grade_answer(
    answer: StudentAnswer, question: Question, points: Decimal, graded_at: datetime
) -> bool:
    """Автоматическая оценка одного ответа; True — нужна ручная проверка."""
    if is_blank(answer.value_json):
        answer.is_correct = False
        answer.awarded_points = Decimal("0")
        answer.requires_manual_grading = False
        answer.graded_at = graded_at
        return False
    if requires_manual_grading(question):
        answer.requires_manual_grading = True
        answer.is_correct = None
        answer.awarded_points = None
        return True
    answer.is_correct = values_equal(question, answer.value_json)
    answer.awarded_points = points if answer.is_correct else Decimal("0")
    answer.requires_manual_grading = False
    answer.graded_at = graded_at
    return False


async def grade_session(db: AsyncSession, session: ExamSession) -> None:
    """Автоматически оценивает закрытые вопросы и выставляет итог сессии (без commit)."""
    question_rows = await session_question_rows(db, session)
    answers = {
        answer.question_id: answer
        for answer in await db.scalars(
            select(StudentAnswer).where(StudentAnswer.session_id == session.id)
        )
    }
    score_possible = Decimal("0")
    score_earned = Decimal("0")
    has_manual = False
    graded_at = utc_now()
    for question, exam_question in question_rows:
        points = question_points(exam_question, question)
        score_possible += points
        answer = answers.get(question.id)
        if answer is None:
            continue
        if auto_grade_answer(answer, question, points, graded_at):
            has_manual = True
        elif answer.awarded_points is not None:
            score_earned += Decimal(str(answer.awarded_points))
    session.score_possible = score_possible
    session.score_earned = score_earned
    session.grading_status = GradingStatus.PENDING_MANUAL if has_manual else GradingStatus.GRADED
