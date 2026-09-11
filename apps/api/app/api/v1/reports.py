"""Отчёты и экспорт (ТЗ §8, §18 GET /reports/sessions/{id}, §37)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from fastapi.responses import JSONResponse, Response
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.ratelimit import check_rate_limit
from ...core.rbac import Perm
from ...schemas.reports import ExamReportOut, ExportOut, QuestionQualityRow, SessionReportOut
from ...services import reports as svc
from ..deps import CurrentUser, get_current_user, require

router = APIRouter(prefix="/reports", tags=["reports"])


def _file(content: bytes, fmt: str, filename: str) -> Response:
    return Response(content=content, media_type=svc.CONTENT_TYPES[fmt], headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@router.get("/sessions/{session_id}", response_model=SessionReportOut)
async def session_report(session_id: str, user: CurrentUser = Depends(get_current_user), db: AsyncSession = Depends(get_db, scope="function")) -> SessionReportOut:
    """Студент — только свой отчёт без evidence и факторов; сотрудники — с правом reports:read."""
    return SessionReportOut(**await svc.session_report(db, user, session_id))


@router.get("/sessions/{session_id}/export", response_model=ExportOut, responses={200: {"content": {"application/json": {}, "text/html": {}}}})
async def session_export(session_id: str, format: str = Query("json", pattern="^(json|html)$"), user: CurrentUser = Depends(require(Perm.REPORTS_EXPORT)), db: AsyncSession = Depends(get_db, scope="function")):  # noqa: ANN201
    await check_rate_limit("admin", user.id)
    report = await svc.session_report(db, user, session_id)
    content = svc.render_session_export(report, format)
    stored = await svc.store_export(db, user, content=content, fmt=format, kind="session", object_id=session_id, exam_id=report["exam"].get("id"), session_id=session_id)
    await svc.audit_export(db, user, kind="session", object_id=session_id, fmt=format, size=len(content), stored=stored is not None)
    if stored:
        return JSONResponse(ExportOut(**stored).model_dump())
    return _file(content, format, f"session-{session_id}.{format}")


@router.get("/exams/{exam_id}", response_model=ExamReportOut)
async def exam_report(exam_id: str, user: CurrentUser = Depends(require(Perm.REPORTS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> ExamReportOut:
    return ExamReportOut(**await svc.exam_report(db, user, exam_id))


@router.get("/exams/{exam_id}/export", response_model=ExportOut, responses={200: {"content": {"application/json": {}, "text/csv": {}, svc.CONTENT_TYPES["xlsx"]: {}}}})
async def exam_export(exam_id: str, format: str = Query("csv", pattern="^(csv|xlsx|json)$"), user: CurrentUser = Depends(require(Perm.REPORTS_EXPORT)), db: AsyncSession = Depends(get_db, scope="function")):  # noqa: ANN201
    await check_rate_limit("admin", user.id)
    report = await svc.exam_report(db, user, exam_id)
    content = svc.render_exam_export(report, format)
    stored = await svc.store_export(db, user, content=content, fmt=format, kind="exam", object_id=exam_id, exam_id=exam_id, session_id=None)
    await svc.audit_export(db, user, kind="exam", object_id=exam_id, fmt=format, size=len(content), stored=stored is not None)
    if stored:
        return JSONResponse(ExportOut(**stored).model_dump())
    return _file(content, format, f"exam-{exam_id}.{format}")


@router.get("/exams/{exam_id}/questions", response_model=list[QuestionQualityRow])
async def exam_questions(exam_id: str, user: CurrentUser = Depends(require(Perm.REPORTS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[QuestionQualityRow]:
    return [QuestionQualityRow(**q) for q in await svc.question_quality(db, user, exam_id)]


@router.get("/research/{exam_id}")
async def research(exam_id: str, user: CurrentUser = Depends(require(Perm.REPORTS_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> dict:
    """Метрики научной оценки (ТЗ §37): precision/recall/F1 по детекторам, agreement AI/human, inter-rater κ."""
    return await svc.research_report(db, user, exam_id)
