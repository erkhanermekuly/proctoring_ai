"""Банки вопросов и вопросы (ТЗ §8, §11): область — автор банка и надзорные роли."""

from fastapi import APIRouter, Depends, Query, Request, Response, status
from fastapi.concurrency import run_in_threadpool
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_bank, authorize_question
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.evidence_storage import EvidenceStorage, get_evidence_storage
from app.exam_bank_sync import sync_bank_exams
from app.models import AnswerOption, Question, QuestionType
from app.question_attachments_api import copy_attachments, remove_quietly
from app.question_attachments_api import router as attachments_router
from app.question_bank_api import READ_PERMISSIONS
from app.question_bank_api import router as banks_router
from app.question_generation_api import router as generation_router
from app.question_rules import normalize_tags
from app.question_service import (
    authoring_response,
    authoring_responses,
    clean_difficulty,
    ensure_question_editable,
    ensure_valid_question,
    load_question,
    replace_options,
)
from app.question_transfer_api import router as transfer_router
from app.schemas import QuestionCreateRequest
from app.schemas_exams import (
    AuthoringQuestionResponse,
    QuestionUpdateRequest,
    error_responses,
)

router = APIRouter(tags=["questions"])


@router.get(
    "/question-banks/{bank_id}/questions",
    response_model=list[AuthoringQuestionResponse],
    responses=error_responses({404: ["QUESTION_BANK_NOT_FOUND"]}),
)
async def list_questions(
    bank_id: str,
    response: Response,
    q: str | None = Query(default=None, max_length=200),
    question_type: QuestionType | None = Query(default=None, alias="type"),
    tag: str | None = Query(default=None, max_length=64),
    include_inactive: bool = False,
    limit: int = Query(default=200, ge=1, le=1000),
    offset: int = Query(default=0, ge=0),
    principal: Principal = Depends(require_permission(*READ_PERMISSIONS)),
    db: AsyncSession = Depends(get_db),
) -> list[AuthoringQuestionResponse]:
    """Вопросы банка с фильтрами; ``X-Total-Count`` — число найденных до пагинации.

    Поиск по тексту и тегу выполняется без учёта регистра для любых алфавитов (casefold),
    поэтому отбор идёт по лёгким колонкам, а полные вопросы загружаются только для страницы.
    """
    bank = await authorize_bank(db, principal, bank_id)
    statement = select(Question.id, Question.prompt, Question.tags_json).where(
        Question.bank_id == bank.id
    )
    if question_type is not None:
        statement = statement.where(Question.question_type == question_type)
    if not include_inactive:
        statement = statement.where(Question.is_active.is_(True))
    rows = (await db.execute(statement.order_by(Question.created_at, Question.id))).all()
    needle = (q or "").strip().casefold()
    tag_key = (tag or "").strip().casefold()
    matched = [
        question_id
        for question_id, prompt, tags in rows
        if (not needle or needle in (prompt or "").casefold())
        and (
            not tag_key
            or any(isinstance(item, str) and item.casefold() == tag_key for item in tags or [])
        )
    ]
    response.headers["X-Total-Count"] = str(len(matched))
    page_ids = matched[offset : offset + limit]
    if not page_ids:
        return []
    loaded = {
        question.id: question
        for question in await db.scalars(select(Question).where(Question.id.in_(page_ids)))
    }
    return await authoring_responses(
        db, principal, [loaded[item] for item in page_ids if item in loaded]
    )


@router.get(
    "/questions/{question_id}",
    response_model=AuthoringQuestionResponse,
    responses=error_responses({404: ["QUESTION_NOT_FOUND"]}),
)
async def get_question(
    question_id: str,
    principal: Principal = Depends(require_permission(*READ_PERMISSIONS)),
    db: AsyncSession = Depends(get_db),
) -> AuthoringQuestionResponse:
    question = await authorize_question(db, principal, question_id)
    return await authoring_response(db, principal, question)


@router.post(
    "/questions",
    response_model=AuthoringQuestionResponse,
    status_code=status.HTTP_201_CREATED,
    responses=error_responses({404: ["QUESTION_BANK_NOT_FOUND"], 422: ["QUESTION_INVALID"]}),
)
async def create_question(
    payload: QuestionCreateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> AuthoringQuestionResponse:
    organization_id, actor_id = principal.organization_id, principal.user.id
    bank = await authorize_bank(db, principal, payload.bank_id)
    texts = [option.text for option in payload.options]
    ensure_valid_question(payload.question_type, texts, payload.content, payload.correct_answer)
    question = Question(
        organization_id=organization_id,
        bank_id=bank.id,
        question_type=payload.question_type,
        prompt=payload.prompt,
        content_json=payload.content,
        correct_answer_json=payload.correct_answer,
        points=payload.points,
        difficulty=clean_difficulty(payload.difficulty),
        tags_json=normalize_tags(payload.tags),
        created_by=actor_id,
        options=[AnswerOption(text=text, position=index) for index, text in enumerate(texts)],
    )
    db.add(question)
    await db.flush()
    add_audit_log(
        db,
        request=request,
        action="question.created",
        object_type="question",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=question.id,
        new_values={"bank_id": bank.id, "question_type": payload.question_type},
    )
    await sync_bank_exams(db, bank.id)
    await db.commit()
    return await authoring_response(db, principal, await load_question(db, question.id))


def question_snapshot(question: Question) -> dict:
    return {
        "bank_id": question.bank_id,
        "question_type": question.question_type,
        "prompt_length": len(question.prompt or ""),
        "points": float(question.points),
        "correct_answer": question.correct_answer_json,
    }


@router.put(
    "/questions/{question_id}",
    response_model=AuthoringQuestionResponse,
    responses=error_responses(
        {
            404: ["QUESTION_NOT_FOUND", "QUESTION_BANK_NOT_FOUND"],
            409: ["QUESTION_IN_USE", "QUESTION_DELETED"],
            422: ["QUESTION_INVALID"],
        }
    ),
)
async def update_question(
    question_id: str,
    payload: QuestionUpdateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> AuthoringQuestionResponse:
    organization_id, actor_id = principal.organization_id, principal.user.id
    question = await authorize_question(db, principal, question_id, lock=True)
    if not question.is_active:
        raise api_error(409, "QUESTION_DELETED", "Restore the question before editing it")
    await ensure_question_editable(db, question)
    if payload.bank_id and payload.bank_id != question.bank_id:
        question.bank_id = (await authorize_bank(db, principal, payload.bank_id)).id
    texts = [option.text for option in payload.options]
    ensure_valid_question(payload.question_type, texts, payload.content, payload.correct_answer)
    old = question_snapshot(question)
    question.question_type = payload.question_type
    question.prompt = payload.prompt
    question.content_json = payload.content
    question.correct_answer_json = payload.correct_answer
    question.points = payload.points
    question.difficulty = clean_difficulty(payload.difficulty)
    question.tags_json = normalize_tags(payload.tags)
    await replace_options(db, question, texts)
    add_audit_log(
        db,
        request=request,
        action="question.updated",
        object_type="question",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=question_id,
        old_values=old,
        new_values=question_snapshot(question),
    )
    await db.commit()
    return await authoring_response(db, principal, await load_question(db, question_id))


async def set_active(
    question_id: str, active: bool, request: Request, principal: Principal, db: AsyncSession
) -> Question:
    organization_id, actor_id = principal.organization_id, principal.user.id
    question = await authorize_question(db, principal, question_id, lock=True)
    if question.is_active != active:
        question.is_active = active
        add_audit_log(
            db,
            request=request,
            action="question.restored" if active else "question.deleted",
            object_type="question",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=question_id,
            old_values={"is_active": not active},
            new_values={"is_active": active},
        )
        await sync_bank_exams(db, question.bank_id)
        await db.commit()
    return question


@router.delete(
    "/questions/{question_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses=error_responses({404: ["QUESTION_NOT_FOUND"]}),
)
async def delete_question(
    question_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Мягкое удаление: вопрос остаётся в уже созданных экзаменах и отчётах."""
    await set_active(question_id, False, request, principal, db)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/questions/{question_id}/restore",
    response_model=AuthoringQuestionResponse,
    responses=error_responses({404: ["QUESTION_NOT_FOUND"]}),
)
async def restore_question(
    question_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> AuthoringQuestionResponse:
    await set_active(question_id, True, request, principal, db)
    return await authoring_response(db, principal, await load_question(db, question_id))


@router.post(
    "/questions/{question_id}/duplicate",
    response_model=AuthoringQuestionResponse,
    status_code=status.HTTP_201_CREATED,
    responses=error_responses({404: ["QUESTION_NOT_FOUND"]}),
)
async def duplicate_question(
    question_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
) -> AuthoringQuestionResponse:
    """Копия вопроса (с вариантами и вложениями) в том же банке — для правки вопроса,
    который уже используется в опубликованном экзамене."""
    organization_id, actor_id = principal.organization_id, principal.user.id
    source = await authorize_question(db, principal, question_id)
    copy = Question(
        organization_id=organization_id,
        bank_id=source.bank_id,
        question_type=source.question_type,
        prompt=source.prompt,
        content_json=source.content_json,
        correct_answer_json=source.correct_answer_json,
        points=source.points,
        difficulty=source.difficulty,
        tags_json=list(source.tags_json or []),
        created_by=actor_id,
        options=[
            AnswerOption(text=option.text, position=option.position) for option in source.options
        ],
    )
    db.add(copy)
    await db.flush()
    copy_id = copy.id
    copied_keys: list[str] = []
    try:
        copied_keys = await copy_attachments(
            db, storage, source_id=question_id, target=copy, actor_id=actor_id
        )
        add_audit_log(
            db,
            request=request,
            action="question.duplicated",
            object_type="question",
            organization_id=organization_id,
            actor_id=actor_id,
            object_id=copy_id,
            new_values={"source_question_id": question_id, "attachments": len(copied_keys)},
        )
        await sync_bank_exams(db, copy.bank_id)
        await db.commit()
    except Exception:
        await db.rollback()
        for key in copied_keys:
            await run_in_threadpool(remove_quietly, storage, key)
        raise
    return await authoring_response(db, principal, await load_question(db, copy_id))


router.include_router(banks_router)
router.include_router(attachments_router)
router.include_router(transfer_router)
router.include_router(generation_router)
