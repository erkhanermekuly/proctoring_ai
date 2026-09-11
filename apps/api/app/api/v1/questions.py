"""Банки вопросов и вопросы (ТЗ §8, §11)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, File, Query, Response, UploadFile
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.rbac import Perm
from ...schemas.common import OkResponse, Page
from ...schemas.questions import BankCreate, BankOut, BankUpdate, QuestionCreate, QuestionImportResult, QuestionOut, QuestionStats, QuestionUpdate
from ...services import questions as svc
from ..deps import CurrentUser, require

router = APIRouter(prefix="/questions", tags=["questions"])


@router.get("/banks", response_model=list[BankOut])
async def list_banks(course_id: str | None = None, include_archived: bool = False, user: CurrentUser = Depends(require(Perm.QUESTIONS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[BankOut]:
    rows = await svc.list_banks(db, user, course_id=course_id, include_archived=include_archived)
    return [BankOut.model_validate({**BankOut.model_validate(b).model_dump(), "question_count": c}) for b, c in rows]


@router.post("/banks", response_model=BankOut, status_code=201)
async def create_bank(body: BankCreate, user: CurrentUser = Depends(require(Perm.QUESTIONS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> BankOut:
    return BankOut.model_validate(await svc.create_bank(db, user, body))


@router.get("/banks/{bank_id}", response_model=BankOut)
async def get_bank(bank_id: str, user: CurrentUser = Depends(require(Perm.QUESTIONS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> BankOut:
    return BankOut.model_validate(await svc.get_bank(db, user, bank_id))


@router.patch("/banks/{bank_id}", response_model=BankOut)
async def update_bank(bank_id: str, body: BankUpdate, user: CurrentUser = Depends(require(Perm.QUESTIONS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> BankOut:
    return BankOut.model_validate(await svc.update_bank(db, user, bank_id, body))


@router.get("/banks/{bank_id}/questions", response_model=Page[QuestionOut])
async def list_questions(
    bank_id: str, question_type: str | None = None, category: str | None = None, tag: str | None = None, difficulty: int | None = Query(None, ge=1, le=5),
    search: str | None = None, include_inactive: bool = False, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=500),
    user: CurrentUser = Depends(require(Perm.QUESTIONS_READ)), db: AsyncSession = Depends(get_db, scope="function"),
) -> Page[QuestionOut]:
    rows, total = await svc.list_questions(db, user, bank_id, question_type=question_type, category=category, tag=tag, difficulty=difficulty, search=search, include_inactive=include_inactive, page=page, page_size=page_size)
    return Page(items=[QuestionOut.model_validate(r) for r in rows], total=total, page=page, page_size=page_size)


@router.post("/banks/{bank_id}/questions", response_model=QuestionOut, status_code=201)
async def create_question(bank_id: str, body: QuestionCreate, user: CurrentUser = Depends(require(Perm.QUESTIONS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> QuestionOut:
    return QuestionOut.model_validate(await svc.create_question(db, user, bank_id, body))


@router.get("/banks/{bank_id}/export")
async def export_bank(bank_id: str, format: str = Query("json", pattern="^(json|csv)$"), user: CurrentUser = Depends(require(Perm.QUESTIONS_IMPORT_EXPORT)), db: AsyncSession = Depends(get_db, scope="function")) -> Response:
    content, media_type, filename = await svc.export_bank(db, user, bank_id, format)
    return Response(content=content, media_type=media_type, headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@router.post("/banks/{bank_id}/import", response_model=QuestionImportResult)
async def import_bank(bank_id: str, file: UploadFile = File(...), format: str | None = Query(None, pattern="^(json|csv)$"), user: CurrentUser = Depends(require(Perm.QUESTIONS_IMPORT_EXPORT)), db: AsyncSession = Depends(get_db, scope="function")) -> QuestionImportResult:
    fmt = format or ("csv" if (file.filename or "").lower().endswith(".csv") else "json")
    content = await file.read()
    return QuestionImportResult(**await svc.import_bank(db, user, bank_id, content, fmt))


@router.get("/{question_id}", response_model=QuestionOut)
async def get_question(question_id: str, user: CurrentUser = Depends(require(Perm.QUESTIONS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> QuestionOut:
    return QuestionOut.model_validate(await svc.get_question(db, user, question_id))


@router.patch("/{question_id}", response_model=QuestionOut)
async def update_question(question_id: str, body: QuestionUpdate, user: CurrentUser = Depends(require(Perm.QUESTIONS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> QuestionOut:
    return QuestionOut.model_validate(await svc.update_question(db, user, question_id, body))


@router.delete("/{question_id}", response_model=OkResponse)
async def delete_question(question_id: str, user: CurrentUser = Depends(require(Perm.QUESTIONS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    await svc.delete_question(db, user, question_id)
    return OkResponse(message="Вопрос деактивирован")


@router.get("/{question_id}/stats", response_model=QuestionStats)
async def question_stats(question_id: str, user: CurrentUser = Depends(require(Perm.QUESTIONS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> QuestionStats:
    return QuestionStats(**await svc.question_stats(db, user, question_id))
