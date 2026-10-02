"""Импорт и экспорт вопросов банка в формате ``proctoring-questions/v1`` (ТЗ §8).

Формат — JSON: ``{"format", "exported_at", "bank": {name, description}, "questions": [
{question_type, prompt, content, correct_answer, options: [{text}], points, difficulty,
tags}]}``; ответы в каноническом формате. Вложения не переносятся (только текст).
Импорт проверяет каждый вопрос отдельно и создаёт корректные; ошибки возвращаются по
индексу элемента. ``?dry_run=true`` — только проверка.
"""

from fastapi import APIRouter, Depends, Request, Response
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_bank
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.exam_bank_sync import sync_bank_exams
from app.models import AnswerOption, Question, uuid_str
from app.question_rules import normalize_tags, question_problems
from app.question_service import clean_difficulty
from app.schemas import AnswerOptionInput
from app.schemas_exams import (
    EXPORT_FORMAT,
    QuestionBankExport,
    QuestionBankExportInfo,
    QuestionExportItem,
    QuestionImportError,
    QuestionImportItem,
    QuestionImportRequest,
    QuestionImportResponse,
    error_responses,
)
from app.timeutils import utc_now

router = APIRouter(tags=["questions"])


@router.get(
    "/question-banks/{bank_id}/export",
    response_model=QuestionBankExport,
    responses=error_responses({404: ["QUESTION_BANK_NOT_FOUND"]}),
)
async def export_bank(
    bank_id: str,
    request: Request,
    response: Response,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> QuestionBankExport:
    organization_id, actor_id = principal.organization_id, principal.user.id
    bank = await authorize_bank(db, principal, bank_id)
    questions = list(
        await db.scalars(
            select(Question)
            .where(Question.bank_id == bank.id, Question.is_active.is_(True))
            .order_by(Question.created_at, Question.id)
        )
    )
    export = QuestionBankExport(
        exported_at=utc_now(),
        bank=QuestionBankExportInfo(name=bank.name, description=bank.description),
        questions=[
            QuestionExportItem(
                question_type=question.question_type,
                prompt=question.prompt,
                content=question.content_json,
                correct_answer=question.correct_answer_json,
                options=[
                    AnswerOptionInput(text=option.text)
                    for option in sorted(question.options, key=lambda item: item.position)
                ],
                points=float(question.points),
                difficulty=question.difficulty,
                tags=list(question.tags_json or []),
            )
            for question in questions
        ],
    )
    add_audit_log(
        db,
        request=request,
        action="question_bank.exported",
        object_type="question_bank",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=bank_id,
        new_values={"format": EXPORT_FORMAT, "questions": len(questions)},
    )
    await db.commit()
    response.headers["Content-Disposition"] = f'attachment; filename="questions-{bank_id}.json"'
    return export


def schema_problems(error: ValidationError) -> list[dict]:
    return [
        {
            "field": ".".join(str(part) for part in item.get("loc", ())),
            "code": "SCHEMA",
            "message": str(item.get("msg", "")),
        }
        for item in error.errors()[:20]
    ]


@router.post(
    "/question-banks/{bank_id}/import",
    response_model=QuestionImportResponse,
    responses=error_responses(
        {404: ["QUESTION_BANK_NOT_FOUND"], 422: ["IMPORT_FORMAT_UNSUPPORTED"]}
    ),
)
async def import_bank(
    bank_id: str,
    payload: QuestionImportRequest,
    request: Request,
    dry_run: bool = False,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> QuestionImportResponse:
    organization_id, actor_id = principal.organization_id, principal.user.id
    bank = await authorize_bank(db, principal, bank_id)
    if payload.format != EXPORT_FORMAT:
        raise api_error(
            422,
            "IMPORT_FORMAT_UNSUPPORTED",
            "Unsupported import format",
            expected=EXPORT_FORMAT,
        )
    errors: list[QuestionImportError] = []
    valid: list[QuestionImportItem] = []
    for index, raw in enumerate(payload.questions):
        try:
            item = QuestionImportItem.model_validate(raw)
        except ValidationError as exc:
            errors.append(
                QuestionImportError(
                    index=index,
                    code="ITEM_INVALID",
                    message="Question does not match the format",
                    problems=schema_problems(exc),
                )
            )
            continue
        texts = [option.text for option in item.options]
        problems = question_problems(item.question_type, texts, item.content, item.correct_answer)
        if problems:
            errors.append(
                QuestionImportError(
                    index=index,
                    code="QUESTION_INVALID",
                    message="Question is invalid",
                    problems=problems,
                )
            )
            continue
        valid.append(item)
    created_ids: list[str] = []
    if not dry_run and valid:
        for item in valid:
            question_id = uuid_str()
            db.add(
                Question(
                    id=question_id,
                    organization_id=organization_id,
                    bank_id=bank.id,
                    question_type=item.question_type,
                    prompt=item.prompt,
                    content_json=item.content,
                    correct_answer_json=item.correct_answer,
                    points=item.points,
                    difficulty=clean_difficulty(item.difficulty),
                    tags_json=normalize_tags(item.tags),
                    created_by=actor_id,
                    options=[
                        AnswerOption(text=option.text, position=position)
                        for position, option in enumerate(item.options)
                    ],
                )
            )
            created_ids.append(question_id)
        add_audit_log(
            db,
            request=request,
            action="question_bank.imported",
            object_type="question_bank",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=bank_id,
            new_values={"created": len(created_ids), "errors": len(errors)},
        )
        await db.flush()
        await sync_bank_exams(db, bank.id)
        await db.commit()
    return QuestionImportResponse(
        created=len(valid),
        errors=errors,
        dry_run=dry_run,
        question_ids=created_ids,
    )
