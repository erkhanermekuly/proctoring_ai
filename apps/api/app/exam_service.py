"""Проверки и операции авторинга экзаменов (без HTTP-роутов)."""

from datetime import datetime
from typing import Any

from pydantic import ValidationError
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.authz import accessible_bank_filter, can_manage_exam
from app.dependencies import Principal
from app.errors import api_error
from app.models import (
    Exam,
    ExamQuestion,
    ExamSection,
    ProctoringPolicy,
    Question,
    QuestionBank,
)
from app.question_rules import is_manually_graded, problem, question_problems
from app.schemas import ExamResponse
from app.session_rules import ExamProctoringRules, validation_fields
from app.timeutils import as_utc, utc_now

Problem = dict[str, Any]


def schedule_problems(
    starts_at: datetime, ends_at: datetime, duration_minutes: int
) -> list[Problem]:
    starts_at, ends_at = as_utc(starts_at), as_utc(ends_at)
    if ends_at <= starts_at:
        return [problem("ends_at", "EXAM_WINDOW_INVALID", "ends_at must be later than starts_at")]
    window_minutes = (ends_at - starts_at).total_seconds() / 60
    if duration_minutes > window_minutes:
        return [
            problem(
                "duration_minutes",
                "EXAM_DURATION_EXCEEDS_WINDOW",
                "Duration is longer than the exam window",
                window_minutes=int(window_minutes),
            )
        ]
    return []


def ensure_window(starts_at: datetime, ends_at: datetime) -> None:
    """Черновик: окно должно быть корректным; длительность против окна проверяется при
    публикации (черновик можно сохранять по частям)."""
    if as_utc(ends_at) <= as_utc(starts_at):
        raise api_error(
            422,
            "EXAM_INVALID",
            "Exam settings are invalid",
            errors=[
                problem("ends_at", "EXAM_WINDOW_INVALID", "ends_at must be later than starts_at")
            ],
        )


def publish_problems(exam: Exam, questions: list[Question]) -> list[Problem]:
    """Готов ли экзамен к публикации: вопросы, выборка, окно, корректность вопросов."""
    problems = schedule_problems(exam.starts_at, exam.ends_at, exam.duration_minutes)
    if not questions:
        problems.append(problem("question_ids", "EXAM_NO_QUESTIONS", "Add at least one question"))
    if exam.questions_per_attempt is not None and exam.questions_per_attempt > len(questions):
        problems.append(
            problem(
                "questions_per_attempt",
                "QUESTIONS_PER_ATTEMPT_TOO_LARGE",
                "More questions per attempt than questions in the exam",
                question_count=len(questions),
            )
        )
    if as_utc(exam.ends_at) <= utc_now():
        problems.append(problem("ends_at", "EXAM_WINDOW_PASSED", "The exam window has ended"))
    for question in questions:
        if not question.is_active:
            problems.append(
                problem(
                    "question_ids",
                    "QUESTION_DELETED",
                    "A deleted question is included",
                    question_id=question.id,
                )
            )
            continue
        texts = [option.text for option in sorted(question.options, key=lambda o: o.position)]
        details = question_problems(
            question.question_type, texts, question.content_json, question.correct_answer_json
        )
        if details:
            problems.append(
                problem(
                    "question_ids",
                    "QUESTION_INVALID",
                    "A question cannot be graded in its current form",
                    question_id=question.id,
                    errors=details,
                )
            )
    return problems


async def ensure_questions_available(
    db: AsyncSession, principal: Principal, question_ids: list[str], already: set[str]
) -> None:
    """Новые вопросы экзамена — активные вопросы доступных principal банков."""
    new_ids = [question_id for question_id in question_ids if question_id not in already]
    if not new_ids:
        return
    found = set(
        await db.scalars(
            select(Question.id)
            .join(QuestionBank, QuestionBank.id == Question.bank_id)
            .where(
                Question.id.in_(new_ids),
                Question.is_active.is_(True),
                accessible_bank_filter(principal),
            )
        )
    )
    missing = sorted(set(new_ids) - found)
    if missing:
        raise api_error(
            422,
            "QUESTIONS_UNAVAILABLE",
            "Some questions do not exist, are deleted or belong to another author",
            question_ids=missing,
        )


async def ensure_policy(db: AsyncSession, organization_id: str, policy_id: str | None) -> None:
    if policy_id is None:
        return
    found = await db.scalar(
        select(ProctoringPolicy.id).where(
            ProctoringPolicy.id == policy_id, ProctoringPolicy.organization_id == organization_id
        )
    )
    if found is None:
        raise api_error(422, "POLICY_NOT_FOUND", "Policy not found in this organization")


def validated_exam_rules(raw: dict[str, Any] | None) -> dict[str, Any] | None:
    """Правила прокторинга экзамена в нормализованном виде (со всеми значениями по умолчанию,
    как у версии политики); ``None`` — экзамен следует политике. Ошибки схемы — 422
    ``EXAM_PROCTORING_INVALID`` с перечнем полей, как у политик."""
    if raw is None:
        return None
    try:
        return ExamProctoringRules.model_validate(raw).model_dump()
    except ValidationError as exc:
        raise api_error(
            422,
            "EXAM_PROCTORING_INVALID",
            "Exam proctoring rules do not match the schema",
            fields=validation_fields(exc),
        ) from exc


async def set_exam_questions(db: AsyncSession, exam_id: str, question_ids: list[str]) -> None:
    """Полный список вопросов экзамена в заданном порядке (переопределения баллов
    сохраняются для оставшихся вопросов)."""
    section = await db.scalar(
        select(ExamSection).where(ExamSection.exam_id == exam_id).order_by(ExamSection.position)
    )
    if section is None:
        section = ExamSection(exam_id=exam_id, title="Main", position=0)
        db.add(section)
        await db.flush()
    section_id = section.id
    overrides = dict(
        (
            await db.execute(
                select(ExamQuestion.question_id, ExamQuestion.points_override).where(
                    ExamQuestion.exam_id == exam_id
                )
            )
        ).all()
    )
    await db.execute(delete(ExamQuestion).where(ExamQuestion.exam_id == exam_id))
    await db.flush()
    for position, question_id in enumerate(question_ids):
        db.add(
            ExamQuestion(
                exam_id=exam_id,
                question_id=question_id,
                section_id=section_id,
                position=position,
                points_override=overrides.get(question_id),
            )
        )
    await db.flush()


async def load_exam_with_questions(db: AsyncSession, exam_id: str) -> Exam | None:
    return await db.scalar(
        select(Exam)
        .options(selectinload(Exam.questions).selectinload(Question.options))
        .where(Exam.id == exam_id)
        .execution_options(populate_existing=True)
    )


EXAM_FIELDS = (
    "title",
    "description",
    "starts_at",
    "ends_at",
    "duration_minutes",
    "max_attempts",
    "randomize_questions",
    "randomize_options",
    "consent_version",
    "requires_camera",
    "requires_microphone",
    "requires_screen_share",
    "requires_identity_check",
    "allowed_materials",
    "results_visibility",
    "policy_id",
    "proctoring_json",
    "questions_per_attempt",
    "question_bank_id",
)


def exam_values(exam: Exam) -> dict[str, Any]:
    values: dict[str, Any] = {}
    for name in EXAM_FIELDS:
        value = getattr(exam, name)
        values[name] = value.isoformat() if hasattr(value, "isoformat") else value
    return values


def staff_exam_response(exam: Exam, can_manage: bool) -> ExamResponse:
    response = ExamResponse.model_validate(exam)
    manual = {
        question.id: is_manually_graded(question.question_type, question.correct_answer_json)
        for question in exam.questions
    }
    questions = [
        item.model_copy(update={"manual_grading": manual.get(item.id, False)})
        for item in response.questions
    ]
    return response.model_copy(
        update={
            "questions": questions,
            "question_count": len(exam.questions),
            "can_manage": can_manage,
        }
    )


async def exam_detail(db: AsyncSession, principal: Principal, exam_id: str) -> ExamResponse:
    exam = await load_exam_with_questions(db, exam_id)
    if exam is None:
        raise api_error(404, "EXAM_NOT_FOUND", "Exam not found")
    return staff_exam_response(exam, await can_manage_exam(db, principal, exam))


def not_editable(exam: Exam) -> Exception:
    return api_error(
        409, "EXAM_NOT_EDITABLE", "Only draft exams can be edited", status=str(exam.status)
    )
