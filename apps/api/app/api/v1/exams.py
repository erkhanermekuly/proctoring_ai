"""Экзамены, секции, назначения, результаты (ТЗ §8, §18: GET /exams/{id})."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.rbac import Perm
from ...core.states import ExamStatus
from ...schemas.common import OkResponse, Page
from ...schemas.exams import (
    AssignmentCreate,
    AssignmentOut,
    ExamCreate,
    ExamOut,
    ExamQuestionCreate,
    ExamStats,
    ExamStudentView,
    ExamUpdate,
    GradingItem,
    ResultRow,
    SectionCreate,
    SectionUpdate,
)
from ...schemas.sessions import SessionBrief
from ...services import exams as svc
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/exams", tags=["exams"])


def _exam_out(exam) -> ExamOut:  # noqa: ANN001
    base = {k: getattr(exam, k) for k in ExamOut.model_fields if k not in ("sections", "question_count", "max_score")}
    sections = [
        {
            "id": s.id, "exam_id": s.exam_id, "title": s.title, "order_index": s.order_index, "bank_id": s.bank_id, "random_count": s.random_count, "shuffle_questions": s.shuffle_questions, "points_override": s.points_override,
            "questions": [{"id": sq.id, "question_id": sq.question_id, "order_index": sq.order_index, "points": sq.points, "question_type": sq.question.question_type.value, "text": sq.question.text, "difficulty": sq.question.difficulty, "category": sq.question.category, "default_points": sq.question.default_points} for sq in s.questions if sq.question],
        }
        for s in exam.sections
    ]
    return ExamOut(**base, sections=sections, question_count=svc.exam_question_count(exam), max_score=svc.exam_max_score(exam))


@router.get("/available", response_model=list[ExamStudentView])
async def available(user: CurrentUser = Depends(require(Perm.SESSIONS_TAKE)), db: AsyncSession = Depends(get_db, scope="function")) -> list[ExamStudentView]:
    return [ExamStudentView(**v) for v in await svc.available_for_student(db, user)]


@router.get("", response_model=Page[ExamOut])
async def list_exams(status: str | None = None, course_id: str | None = None, mine: bool = False, search: str | None = None, page: int = Query(1, ge=1), page_size: int = Query(50, ge=1, le=200), user: CurrentUser = Depends(require(Perm.EXAMS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> Page[ExamOut]:
    if not user.has_any(Perm.EXAMS_WRITE, Perm.PROCTOR_LIVE, Perm.RESULTS_READ, Perm.INCIDENTS_REVIEW):
        # студент: только доступные экзамены
        rows = await svc.available_for_student(db, user)
        return Page(items=[], total=len(rows), page=1, page_size=len(rows) or 1)
    rows, total = await svc.list_exams(db, user, status=status, course_id=course_id, mine=mine, search=search, page=page, page_size=page_size)
    return Page(items=[_exam_out(e) for e in rows], total=total, page=page, page_size=page_size)


@router.post("", response_model=ExamOut, status_code=201)
async def create_exam(body: ExamCreate, user: CurrentUser = Depends(require(Perm.EXAMS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    return _exam_out(await svc.create_exam(db, user, body))


@router.get("/{exam_id}", response_model=ExamOut | ExamStudentView)
async def get_exam(exam_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")):  # noqa: ANN201
    exam = await svc.get_exam(db, user, exam_id)
    if user.has_any(Perm.EXAMS_WRITE, Perm.PROCTOR_LIVE, Perm.RESULTS_READ, Perm.INCIDENTS_REVIEW):
        return _exam_out(exam)
    return ExamStudentView(**await svc.student_view(db, user, exam))


@router.patch("/{exam_id}", response_model=ExamOut)
async def update_exam(exam_id: str, body: ExamUpdate, user: CurrentUser = Depends(require(Perm.EXAMS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    return _exam_out(await svc.update_exam(db, user, exam_id, body))


@router.post("/{exam_id}/publish", response_model=ExamOut)
async def publish(exam_id: str, user: CurrentUser = Depends(require(Perm.EXAMS_PUBLISH)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    await svc.set_status(db, user, exam_id, ExamStatus.PUBLISHED)
    return _exam_out(await svc.get_exam(db, user, exam_id))


@router.post("/{exam_id}/unpublish", response_model=ExamOut)
async def unpublish(exam_id: str, user: CurrentUser = Depends(require(Perm.EXAMS_PUBLISH)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    await svc.set_status(db, user, exam_id, ExamStatus.DRAFT)
    return _exam_out(await svc.get_exam(db, user, exam_id))


@router.post("/{exam_id}/archive", response_model=ExamOut)
async def archive(exam_id: str, user: CurrentUser = Depends(require(Perm.EXAMS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    await svc.set_status(db, user, exam_id, ExamStatus.ARCHIVED)
    return _exam_out(await svc.get_exam(db, user, exam_id))


@router.delete("/{exam_id}", response_model=OkResponse)
async def delete_exam(exam_id: str, user: CurrentUser = Depends(require(Perm.EXAMS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    """Удалить экзамен полностью. Доступно, пока по нему нет сессий; иначе — только архив."""
    await svc.delete_exam(db, user, exam_id)
    return OkResponse(message="Экзамен удалён")


@router.post("/{exam_id}/sections", response_model=ExamOut, status_code=201)
async def add_section(exam_id: str, body: SectionCreate, user: CurrentUser = Depends(require(Perm.EXAMS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    return _exam_out(await svc.add_section(db, user, exam_id, body))


@router.patch("/{exam_id}/sections/{section_id}", response_model=ExamOut)
async def update_section(exam_id: str, section_id: str, body: SectionUpdate, user: CurrentUser = Depends(require(Perm.EXAMS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    return _exam_out(await svc.update_section(db, user, exam_id, section_id, body))


@router.delete("/{exam_id}/sections/{section_id}", response_model=ExamOut)
async def delete_section(exam_id: str, section_id: str, user: CurrentUser = Depends(require(Perm.EXAMS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    return _exam_out(await svc.delete_section(db, user, exam_id, section_id))


@router.post("/{exam_id}/questions", response_model=ExamOut, status_code=201)
async def add_exam_question(exam_id: str, body: ExamQuestionCreate, user: CurrentUser = Depends(require(Perm.EXAMS_WRITE, Perm.QUESTIONS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    """Создать вопрос прямо в экзамене: собственный банк экзамена и секция «Вопросы» создаются автоматически."""
    return _exam_out(await svc.add_exam_question(db, user, exam_id, body))


@router.delete("/{exam_id}/sections/{section_id}/questions/{question_id}", response_model=ExamOut)
async def remove_exam_question(exam_id: str, section_id: str, question_id: str, user: CurrentUser = Depends(require(Perm.EXAMS_WRITE)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamOut:
    """Убрать вопрос из экзамена (вопрос собственного банка экзамена деактивируется, если больше нигде не используется)."""
    return _exam_out(await svc.remove_exam_question(db, user, exam_id, section_id, question_id))


@router.get("/{exam_id}/assignments", response_model=list[AssignmentOut])
async def list_assignments(exam_id: str, user: CurrentUser = Depends(require(Perm.EXAMS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[AssignmentOut]:
    return [AssignmentOut.model_validate(a) for a in await svc.list_assignments(db, user, exam_id)]


@router.post("/{exam_id}/assignments", response_model=list[AssignmentOut], status_code=201)
async def create_assignments(exam_id: str, body: AssignmentCreate, user: CurrentUser = Depends(require(Perm.EXAMS_ASSIGN)), db: AsyncSession = Depends(get_db, scope="function")) -> list[AssignmentOut]:
    return [AssignmentOut.model_validate(a) for a in await svc.create_assignments(db, user, exam_id, body)]


@router.delete("/{exam_id}/assignments/{assignment_id}", response_model=OkResponse)
async def deactivate_assignment(exam_id: str, assignment_id: str, user: CurrentUser = Depends(require(Perm.EXAMS_ASSIGN)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    await svc.deactivate_assignment(db, user, exam_id, assignment_id)
    return OkResponse(message="Назначение отключено")


@router.get("/{exam_id}/sessions", response_model=list[SessionBrief])
async def exam_sessions(exam_id: str, status: str | None = None, user: CurrentUser = Depends(require(Perm.SESSIONS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[SessionBrief]:
    return [SessionBrief.model_validate(s) for s in await svc.exam_sessions(db, user, exam_id, status=status)]


@router.get("/{exam_id}/stats", response_model=ExamStats)
async def stats(exam_id: str, user: CurrentUser = Depends(require(Perm.RESULTS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamStats:
    return ExamStats(**await svc.exam_stats(db, user, exam_id))


@router.get("/{exam_id}/results", response_model=list[ResultRow])
async def results(exam_id: str, user: CurrentUser = Depends(require(Perm.RESULTS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[ResultRow]:
    return [ResultRow(**r) for r in await svc.results_rows(db, user, exam_id)]


class ReleaseIn(BaseModel):
    session_ids: list[str] | None = None


@router.post("/{exam_id}/results/release", response_model=OkResponse)
async def release(exam_id: str, body: ReleaseIn | None = None, user: CurrentUser = Depends(require(Perm.RESULTS_GRADE)), db: AsyncSession = Depends(get_db, scope="function")) -> OkResponse:
    n = await svc.release_results(db, user, exam_id, body.session_ids if body else None)
    return OkResponse(message="Результаты опубликованы", data={"released": n})


@router.get("/{exam_id}/grading", response_model=list[GradingItem])
async def grading_queue(exam_id: str, user: CurrentUser = Depends(require(Perm.RESULTS_GRADE)), db: AsyncSession = Depends(get_db, scope="function")) -> list[GradingItem]:
    return [GradingItem(**g) for g in await svc.grading_queue(db, user, exam_id)]
