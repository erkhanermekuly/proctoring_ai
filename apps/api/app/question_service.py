"""Общая логика банков вопросов: проверка, использование в экзаменах, представления."""

from typing import Any

from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.dependencies import Principal
from app.errors import api_error
from app.media import issue_media_url
from app.models import (
    AnswerOption,
    Exam,
    ExamQuestion,
    ExamStatus,
    MediaFile,
    MediaKind,
    MediaStatus,
    Question,
)
from app.question_rules import question_problems
from app.schemas_exams import AuthoringQuestionResponse, QuestionAttachmentInfo

MAX_ATTACHMENTS_PER_QUESTION = 10


def ensure_valid_question(
    question_type: str,
    option_texts: list[str],
    content: dict[str, Any] | None,
    correct_answer: Any,
) -> None:
    problems = question_problems(question_type, option_texts, content, correct_answer)
    if problems:
        raise api_error(422, "QUESTION_INVALID", "Question is invalid", errors=problems)


def clean_difficulty(value: str | None) -> str | None:
    if value is None:
        return None
    return value.strip() or None


async def question_usage(db: AsyncSession, question_ids: list[str]) -> dict[str, tuple[int, bool]]:
    """question_id → (число экзаменов, входит ли в не-черновой экзамен)."""
    if not question_ids:
        return {}
    rows = (
        await db.execute(
            select(ExamQuestion.question_id, Exam.status, func.count(ExamQuestion.exam_id))
            .join(Exam, Exam.id == ExamQuestion.exam_id)
            .where(ExamQuestion.question_id.in_(question_ids))
            .group_by(ExamQuestion.question_id, Exam.status)
        )
    ).all()
    usage: dict[str, tuple[int, bool]] = {}
    for question_id, exam_status, count in rows:
        total, locked = usage.get(question_id, (0, False))
        usage[question_id] = (total + int(count), locked or exam_status != ExamStatus.DRAFT)
    return usage


async def ensure_question_editable(db: AsyncSession, question: Question) -> None:
    """Содержимое вопроса из опубликованного/архивного экзамена менять нельзя."""
    _, locked = (await question_usage(db, [question.id])).get(question.id, (0, False))
    if locked:
        raise api_error(
            409,
            "QUESTION_IN_USE",
            "Question is used by a published or archived exam; duplicate it to edit",
        )


async def question_attachments(
    db: AsyncSession, question_ids: list[str]
) -> dict[str, list[MediaFile]]:
    if not question_ids:
        return {}
    files = await db.scalars(
        select(MediaFile)
        .where(
            MediaFile.question_id.in_(question_ids),
            MediaFile.kind == MediaKind.QUESTION_ATTACHMENT,
            MediaFile.status == MediaStatus.AVAILABLE,
        )
        .order_by(MediaFile.created_at, MediaFile.id)
    )
    grouped: dict[str, list[MediaFile]] = {}
    for item in files:
        if item.question_id:
            grouped.setdefault(item.question_id, []).append(item)
    return grouped


def attachment_info(
    principal: Principal, media: MediaFile, *, with_url: bool = True
) -> QuestionAttachmentInfo:
    url, expires_at = (None, None)
    if with_url:
        url, expires_at = issue_media_url(
            object_key=media.object_key,
            media_type=media.media_type,
            filename=media.filename,
            organization_id=media.organization_id,
            user_id=principal.user.id,
            kind="question",
            ref_id=media.id,
        )
    return QuestionAttachmentInfo(
        id=media.id,
        filename=media.filename,
        media_type=media.media_type,
        size_bytes=media.size_bytes,
        sha256=media.sha256,
        url=url,
        expires_at=expires_at,
    )


async def authoring_responses(
    db: AsyncSession, principal: Principal, questions: list[Question]
) -> list[AuthoringQuestionResponse]:
    ids = [question.id for question in questions]
    usage = await question_usage(db, ids)
    files = await question_attachments(db, ids)
    responses: list[AuthoringQuestionResponse] = []
    for question in questions:
        exam_count, in_use = usage.get(question.id, (0, False))
        base = AuthoringQuestionResponse.model_validate(question)
        responses.append(
            base.model_copy(
                update={
                    "in_use": in_use,
                    "exam_count": exam_count,
                    "attachments": [
                        attachment_info(principal, item) for item in files.get(question.id, [])
                    ],
                }
            )
        )
    return responses


async def authoring_response(
    db: AsyncSession, principal: Principal, question: Question
) -> AuthoringQuestionResponse:
    return (await authoring_responses(db, principal, [question]))[0]


async def replace_options(db: AsyncSession, question: Question, texts: list[str]) -> None:
    """Варианты пересоздаются целиком (вопрос не используется в выданных экзаменах).

    Удаление выполняется отдельным flush до вставки: уникальность (question_id, position)
    иначе нарушилась бы, так как unit of work вставляет раньше, чем удаляет.
    """
    current = [option.text for option in sorted(question.options, key=lambda o: o.position)]
    if current == texts:
        return
    question_id = question.id
    await db.execute(delete(AnswerOption).where(AnswerOption.question_id == question_id))
    db.expire(question, ["options"])
    await db.flush()
    for position, text in enumerate(texts):
        db.add(AnswerOption(question_id=question_id, text=text, position=position))
    await db.flush()


async def load_question(db: AsyncSession, question_id: str) -> Question:
    """Свежая копия вопроса с вариантами (после изменений в этой транзакции)."""
    question = await db.scalar(
        select(Question).where(Question.id == question_id).execution_options(populate_existing=True)
    )
    if question is None:
        raise api_error(404, "QUESTION_NOT_FOUND", "Question not found")
    return question
