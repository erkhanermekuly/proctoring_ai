"""Банки вопросов: список, создание, просмотр, переименование (ТЗ §8).

Банк видят и изменяют его автор и надзорные роли (``authz.accessible_bank_filter``).
"""

from fastapi import APIRouter, Depends, Request, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import accessible_bank_filter, authorize_bank
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.models import Question, QuestionBank
from app.schemas import QuestionBankCreateRequest, QuestionBankResponse
from app.schemas_exams import QuestionBankUpdateRequest, error_responses

router = APIRouter(tags=["questions"])
# Чтение банков и вопросов нужно и составителю экзаменов.
READ_PERMISSIONS = ("questions.manage", "exams.manage")


def bank_exists() -> Exception:
    return api_error(409, "QUESTION_BANK_EXISTS", "A bank with this name already exists")


@router.get("/question-banks", response_model=list[QuestionBankResponse])
async def list_question_banks(
    principal: Principal = Depends(require_permission(*READ_PERMISSIONS)),
    db: AsyncSession = Depends(get_db),
) -> list[QuestionBankResponse]:
    banks = list(
        await db.scalars(
            select(QuestionBank)
            .where(accessible_bank_filter(principal))
            .order_by(QuestionBank.name, QuestionBank.id)
        )
    )
    counts = dict(
        (
            await db.execute(
                select(Question.bank_id, func.count(Question.id))
                .where(
                    Question.bank_id.in_([bank.id for bank in banks]),
                    Question.is_active.is_(True),
                )
                .group_by(Question.bank_id)
            )
        ).all()
        if banks
        else []
    )
    return [
        QuestionBankResponse.model_validate(bank).model_copy(
            update={"question_count": int(counts.get(bank.id, 0))}
        )
        for bank in banks
    ]


@router.post(
    "/question-banks",
    response_model=QuestionBankResponse,
    status_code=status.HTTP_201_CREATED,
    responses=error_responses({409: ["QUESTION_BANK_EXISTS"]}),
)
async def create_question_bank(
    payload: QuestionBankCreateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> QuestionBankResponse:
    organization_id, actor_id = principal.organization_id, principal.user.id
    bank = QuestionBank(
        organization_id=organization_id,
        name=payload.name.strip(),
        description=payload.description,
        created_by=actor_id,
    )
    db.add(bank)
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise bank_exists() from exc
    add_audit_log(
        db,
        request=request,
        action="question_bank.created",
        object_type="question_bank",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=bank.id,
        new_values={"name": bank.name},
    )
    await db.commit()
    return QuestionBankResponse.model_validate(bank).model_copy(update={"question_count": 0})


@router.get(
    "/question-banks/{bank_id}",
    response_model=QuestionBankResponse,
    responses=error_responses({404: ["QUESTION_BANK_NOT_FOUND"]}),
)
async def get_question_bank(
    bank_id: str,
    principal: Principal = Depends(require_permission(*READ_PERMISSIONS)),
    db: AsyncSession = Depends(get_db),
) -> QuestionBankResponse:
    bank = await authorize_bank(db, principal, bank_id)
    count = await db.scalar(
        select(func.count(Question.id)).where(
            Question.bank_id == bank.id, Question.is_active.is_(True)
        )
    )
    return QuestionBankResponse.model_validate(bank).model_copy(
        update={"question_count": int(count or 0)}
    )


@router.patch(
    "/question-banks/{bank_id}",
    response_model=QuestionBankResponse,
    responses=error_responses({404: ["QUESTION_BANK_NOT_FOUND"], 409: ["QUESTION_BANK_EXISTS"]}),
)
async def update_question_bank(
    bank_id: str,
    payload: QuestionBankUpdateRequest,
    request: Request,
    principal: Principal = Depends(require_permission("questions.manage")),
    db: AsyncSession = Depends(get_db),
) -> QuestionBankResponse:
    organization_id, actor_id = principal.organization_id, principal.user.id
    bank = await authorize_bank(db, principal, bank_id, lock=True)
    old = {"name": bank.name, "description": bank.description}
    if payload.name is not None:
        bank.name = payload.name.strip()
    if "description" in payload.model_fields_set:
        bank.description = payload.description
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        raise bank_exists() from exc
    add_audit_log(
        db,
        request=request,
        action="question_bank.updated",
        object_type="question_bank",
        organization_id=organization_id,
        actor_id=actor_id,
        object_id=bank_id,
        old_values=old,
        new_values={"name": bank.name, "description": bank.description},
    )
    await db.commit()
    return await get_question_bank(bank_id, principal, db)
