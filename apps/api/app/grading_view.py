"""Представление попытки для проверяющего: вопросы, ответы, правильные ответы, файлы."""

from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import raiseload

from app.dependencies import Principal
from app.grading import question_points, requires_manual_grading, session_question_rows
from app.media import issue_media_url
from app.models import (
    Exam,
    ExamSession,
    MediaFile,
    MediaKind,
    MediaStatus,
    StudentAnswer,
    User,
)
from app.question_service import attachment_info, question_attachments
from app.schemas import AnswerOptionResponse
from app.schemas_results import (
    AnswerFileInfo,
    GradingItem,
    GradingSessionInfo,
    SessionGradingResponse,
)


def as_float(value: object) -> float | None:
    return None if value is None else float(Decimal(str(value)))


def answer_file_id(value: object) -> str | None:
    if isinstance(value, dict) and isinstance(value.get("file_id"), str):
        return value["file_id"]
    return None


def file_info(principal: Principal, media: MediaFile) -> AnswerFileInfo:
    url, expires_at = issue_media_url(
        object_key=media.object_key,
        media_type=media.media_type,
        filename=media.filename,
        organization_id=media.organization_id,
        user_id=principal.user.id,
        kind="answer",
        ref_id=media.id,
    )
    return AnswerFileInfo(
        id=media.id,
        filename=media.filename,
        media_type=media.media_type,
        size_bytes=media.size_bytes,
        sha256=media.sha256,
        url=url,
        expires_at=expires_at,
    )


async def session_grading(
    db: AsyncSession, principal: Principal, session: ExamSession
) -> SessionGradingResponse:
    exam = await db.get(Exam, session.exam_id, options=[raiseload(Exam.questions)])
    student = await db.get(User, session.student_id)
    rows = await session_question_rows(db, session)
    answers = {
        answer.question_id: answer
        for answer in await db.scalars(
            select(StudentAnswer).where(StudentAnswer.session_id == session.id)
        )
    }
    attachments = await question_attachments(db, [question.id for question, _ in rows])
    file_ids = {
        file_id
        for answer in answers.values()
        if (file_id := answer_file_id(answer.value_json)) is not None
    }
    files = (
        {
            media.id: media
            for media in await db.scalars(
                select(MediaFile).where(
                    MediaFile.id.in_(file_ids),
                    MediaFile.session_id == session.id,
                    MediaFile.kind == MediaKind.ANSWER_FILE,
                    MediaFile.status == MediaStatus.AVAILABLE,
                )
            )
        }
        if file_ids
        else {}
    )
    items: list[GradingItem] = []
    for number, (question, exam_question) in enumerate(rows, start=1):
        answer = answers.get(question.id)
        manual = requires_manual_grading(question)
        media = None
        if answer is not None:
            media = files.get(answer_file_id(answer.value_json) or "")
            if media is not None and media.question_id not in {None, question.id}:
                media = None
        items.append(
            GradingItem(
                question_id=question.id,
                number=number,
                question_type=question.question_type,
                prompt=question.prompt,
                content_json=question.content_json,
                options=[
                    AnswerOptionResponse.model_validate(option)
                    for option in sorted(question.options, key=lambda item: item.position)
                ],
                correct_answer=question.correct_answer_json,
                max_points=float(question_points(exam_question, question)),
                manual=manual,
                answered=answer is not None,
                value=answer.value_json if answer else None,
                version=answer.version if answer else None,
                answered_at=answer.server_timestamp if answer else None,
                is_correct=answer.is_correct if answer else None,
                awarded_points=as_float(answer.awarded_points) if answer else None,
                requires_manual_grading=bool(answer and answer.requires_manual_grading),
                graded_at=answer.graded_at if answer else None,
                graded_by=answer.graded_by if answer else None,
                grader_comment=answer.grader_comment if answer else None,
                overridden=bool(answer and not manual and answer.graded_by),
                file=file_info(principal, media) if media else None,
                attachments=[
                    attachment_info(principal, item) for item in attachments.get(question.id, [])
                ],
            )
        )
    return SessionGradingResponse(
        session=GradingSessionInfo(
            id=session.id,
            exam_id=session.exam_id,
            exam_title=exam.title if exam else "",
            student_id=session.student_id,
            student_name=student.full_name if student else "",
            student_email=student.email if student else "",
            attempt_number=session.attempt_number,
            status=session.status,
            started_at=session.started_at,
            submitted_at=session.submitted_at,
            grading_status=session.grading_status,
            score_earned=as_float(session.score_earned),
            score_possible=as_float(session.score_possible),
        ),
        items=items,
    )
