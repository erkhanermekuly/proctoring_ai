"""Экзамен попытки глазами студента (GET /sessions/{id}).

- только вопросы попытки (``exam_sessions.selected_question_ids``, NULL — все);
- порядок вопросов (``randomize_questions``) и вариантов (``randomize_options``; ORDERING и
  MATCHING — всегда) задаёт сервер детерминированно по сессии, клиент ничего не сортирует;
- ``position`` варианта — номер в порядке показа, авторская позиция не раскрывается;
- цели MATCHING — отдельным полем ``targets [{index, text}]`` в перемешанном порядке;
- из ``content`` передаются только презентационные ключи;
- вложения — короткоживущие ссылки ``/api/v1/media/<token>`` до ``server_deadline + grace``;
- ``limits`` — пределы размеров ответа, файла ответа и снимка личности, которые проверяет
  сервер (клиент проверяет их заранее и показывает студенту).
"""

from collections.abc import Iterable
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.media import issue_media_url
from app.models import (
    Exam,
    ExamAssignment,
    ExamSession,
    MediaFile,
    MediaKind,
    MediaStatus,
    Question,
    QuestionType,
    ResultsVisibility,
)
from app.schemas import SessionResponse
from app.schemas_delivery import (
    DeliveryExamResponse,
    DeliveryLimitsResponse,
    DeliveryOptionResponse,
    DeliveryQuestionResponse,
    LastSessionSummary,
    MatchingTargetResponse,
    QuestionAttachmentResponse,
    StudentExamResponse,
)
from app.session_rules import (
    FINISHED_SESSION_STATUSES,
    attempt_limit,
    deadline_with_grace,
    results_visibility,
    shuffle_digest,
    snapshot_window_end,
    student_scores,
    window_end,
)
from app.timeutils import utc_now

# Ключи content_json, которые видит студент. Всё остальное (в т.ч. возможные подсказки и
# решения, добавленные автором) остаётся на сервере.
STUDENT_CONTENT_KEYS = frozenset({"tolerance", "unit", "case_sensitive", "placeholder"})
# Типы, у которых порядок вариантов сам по себе является ответом или подсказкой.
ALWAYS_SHUFFLED_TYPES = frozenset({QuestionType.ORDERING, QuestionType.MATCHING})


def session_question_ids(session: ExamSession, exam_question_ids: list[str]) -> list[str]:
    """Вопросы попытки в авторском порядке экзамена."""
    selected = session.selected_question_ids
    if not selected:
        return list(exam_question_ids)
    chosen = set(selected)
    return [qid for qid in exam_question_ids if qid in chosen]


def matching_target_texts(question: Question) -> list[str]:
    """Цели MATCHING из ``content.targets`` (строки; объекты — по полю text)."""
    raw = (question.content_json or {}).get("targets")
    if not isinstance(raw, list):
        return []
    texts: list[str] = []
    for item in raw:
        if isinstance(item, dict):
            texts.append(str(item.get("text", "")))
        else:
            texts.append(str(item))
    return texts


def student_content(question: Question) -> dict[str, Any] | None:
    content = question.content_json
    if not isinstance(content, dict):
        return None
    return {key: value for key, value in content.items() if key in STUDENT_CONTENT_KEYS}


def _ordered(items: Iterable[Any], key: Any, shuffle: bool) -> list[Any]:
    listed = list(items)
    return sorted(listed, key=key) if shuffle else listed


def delivery_question(
    session_id: str,
    question: Question,
    *,
    shuffle_options: bool,
    attachments: list[QuestionAttachmentResponse],
) -> DeliveryQuestionResponse:
    qid = question.id
    shuffle = shuffle_options or question.question_type in ALWAYS_SHUFFLED_TYPES
    # Варианты в авторском порядке (relationship упорядочен по position), затем HMAC.
    options = _ordered(
        sorted(question.options, key=lambda option: option.position),
        lambda option: shuffle_digest(session_id, qid, "options", option.id),
        shuffle,
    )
    targets: list[MatchingTargetResponse] = []
    if question.question_type == QuestionType.MATCHING:
        texts = matching_target_texts(question)
        order = sorted(
            range(len(texts)),
            key=lambda index: shuffle_digest(session_id, qid, "targets", str(index)),
        )
        targets = [MatchingTargetResponse(index=index, text=texts[index]) for index in order]
    return DeliveryQuestionResponse(
        id=qid,
        question_type=str(question.question_type),
        prompt=question.prompt,
        content_json=student_content(question),
        points=float(question.points),
        options=[
            DeliveryOptionResponse(id=option.id, text=option.text, position=index)
            for index, option in enumerate(options)
        ],
        targets=targets,
        attachments=attachments,
    )


async def question_attachments(
    db: AsyncSession,
    session: ExamSession,
    question_ids: list[str],
    *,
    user_id: str,
) -> dict[str, list[QuestionAttachmentResponse]]:
    """Ссылки на вложения вопросов, действующие до конца попытки (не дольше 12 ч)."""
    if not question_ids:
        return {}
    rows = list(
        await db.scalars(
            select(MediaFile)
            .where(
                MediaFile.organization_id == session.organization_id,
                MediaFile.kind == MediaKind.QUESTION_ATTACHMENT,
                MediaFile.question_id.in_(question_ids),
                MediaFile.status == MediaStatus.AVAILABLE,
                MediaFile.deleted_at.is_(None),
            )
            .order_by(MediaFile.created_at, MediaFile.id)
        )
    )
    settings = get_settings()
    expires_at: datetime = deadline_with_grace(session) or (
        utc_now() + timedelta(seconds=settings.media_url_ttl_seconds)
    )
    result: dict[str, list[QuestionAttachmentResponse]] = {}
    for media in rows:
        url, until = issue_media_url(
            object_key=media.object_key,
            media_type=media.media_type,
            filename=media.filename,
            organization_id=session.organization_id,
            user_id=user_id,
            kind="question",
            ref_id=media.id,
            expires_at=expires_at,
        )
        result.setdefault(str(media.question_id), []).append(
            QuestionAttachmentResponse(
                id=media.id,
                filename=media.filename,
                media_type=media.media_type,
                url=url,
                expires_at=until,
            )
        )
    return result


def delivery_limits() -> DeliveryLimitsResponse:
    """Пределы размеров, которые проверяет сервер (байты)."""
    settings = get_settings()
    return DeliveryLimitsResponse(
        # Размер value проверяет схема автосохранения (app.schemas.AnswerAutosaveRequest).
        answer_value_max_bytes=settings.answer_value_max_bytes,
        answer_file_max_bytes=settings.answer_file_max_bytes,
        identity_check_max_bytes=settings.identity_check_max_bytes,
    )


async def delivery_exam(
    db: AsyncSession,
    session: ExamSession,
    exam: Exam,
    *,
    user_id: str,
    include_questions: bool,
) -> DeliveryExamResponse:
    """Экзамен попытки; вопросы — только если ``include_questions`` (идущая сессия)."""
    by_id = {question.id: question for question in exam.questions}
    question_ids = session_question_ids(session, [question.id for question in exam.questions])
    questions: list[DeliveryQuestionResponse] = []
    if include_questions:
        ordered_ids = _ordered(
            question_ids,
            lambda qid: shuffle_digest(session.id, "questions", qid),
            exam.randomize_questions,
        )
        attachments = await question_attachments(db, session, ordered_ids, user_id=user_id)
        questions = [
            delivery_question(
                session.id,
                by_id[qid],
                shuffle_options=exam.randomize_options,
                attachments=attachments.get(qid, []),
            )
            for qid in ordered_ids
            if qid in by_id
        ]
    return DeliveryExamResponse(
        id=exam.id,
        title=exam.title,
        description=exam.description,
        status=str(exam.status),
        starts_at=exam.starts_at,
        ends_at=snapshot_window_end(session, exam.ends_at),
        duration_minutes=exam.duration_minutes,
        max_attempts=exam.max_attempts,
        consent_version=exam.consent_version,
        requires_camera=exam.requires_camera,
        requires_microphone=exam.requires_microphone,
        requires_screen_share=exam.requires_screen_share,
        requires_identity_check=exam.requires_identity_check,
        allowed_materials=exam.allowed_materials,
        results_visibility=results_visibility(session),
        randomize_questions=exam.randomize_questions,
        randomize_options=exam.randomize_options,
        question_count=len(question_ids),
        questions=questions,
        limits=delivery_limits(),
    )


def student_exam(exam: Exam, assignment: ExamAssignment | None = None) -> StudentExamResponse:
    """Экзамен для студента: окно и число попыток — с учётом выданного повторного доступа."""
    return StudentExamResponse(
        id=exam.id,
        title=exam.title,
        description=exam.description,
        status=str(exam.status),
        starts_at=exam.starts_at,
        ends_at=window_end(exam, assignment),
        duration_minutes=exam.duration_minutes,
        max_attempts=attempt_limit(exam, assignment),
        consent_version=exam.consent_version,
        requires_camera=exam.requires_camera,
        requires_microphone=exam.requires_microphone,
        requires_screen_share=exam.requires_screen_share,
        requires_identity_check=exam.requires_identity_check,
        allowed_materials=exam.allowed_materials,
        results_visibility=exam.results_visibility or ResultsVisibility.AFTER_GRADING,
    )


def student_session(session: ExamSession, *, awaiting_review: bool) -> SessionResponse:
    """Сессия для студента: баллы скрыты, пока их нельзя показывать (results_visibility).

    ``awaiting_review`` — эпизоды попытки ещё проверяет проктор: студенту это сообщается,
    балл от этого не зависит."""
    earned, possible = student_scores(session)
    return SessionResponse.model_validate(session).model_copy(
        update={
            "score_earned": earned,
            "score_possible": possible,
            "awaiting_proctor_review": awaiting_review,
        }
    )


def start_blocked_reason(
    exam: Exam,
    attempts: list[ExamSession],
    active: ExamSession | None,
    now: datetime,
    assignment: ExamAssignment | None = None,
) -> str | None:
    if active is not None:
        return "SESSION_OPEN"
    if len(attempts) >= attempt_limit(exam, assignment):
        return "NO_ATTEMPTS_LEFT"
    if now < exam.starts_at:
        return "NOT_STARTED"
    if now >= window_end(exam, assignment):
        return "WINDOW_CLOSED"
    return None


def last_session_summary(
    attempts: list[ExamSession], awaiting_review: set[str]
) -> LastSessionSummary | None:
    finished = [item for item in attempts if item.status in FINISHED_SESSION_STATUSES]
    if not finished:
        return None
    last = max(finished, key=lambda item: item.attempt_number)
    waiting = last.id in awaiting_review
    earned, possible = student_scores(last)
    return LastSessionSummary(
        id=last.id,
        attempt_number=last.attempt_number,
        status=str(last.status),
        submitted_at=last.submitted_at,
        score_earned=earned,
        score_possible=possible,
        grading_status=last.grading_status,
        awaiting_proctor_review=waiting,
    )
