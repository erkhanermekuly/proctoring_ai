"""Отчёты по сессиям и экзаменам, статистика вопросов, экспорт CSV (ТЗ §8).

Отчёты содержат результаты, поэтому доступны только управляющим экзаменом (владелец,
TEACHER-сотрудник, надзор) с правом ``reports.read``. Риск в отчёте — не решение:
``human_review_required`` всегда true.
"""

import csv
import io

from fastapi import APIRouter, Depends, Request, Response
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.authz import authorize_exam, authorize_session
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.exam_stats import exam_stats
from app.models import (
    EvidenceArtifact,
    EvidenceKind,
    EvidenceStatus,
    Exam,
    ExamSession,
    IdentityCheck,
    ProctoringIncident,
    SessionRisk,
    User,
)
from app.schemas import SessionReportResponse
from app.schemas_exams import error_responses
from app.schemas_results import ExamStatsResponse

router = APIRouter(tags=["reports"])
CSV_COLUMNS = [
    "session_id",
    "student_id",
    "status",
    "score_earned",
    "score_possible",
    "risk_score",
    "incidents",
    "evidence_count",
    # Добавлены в фазе B (в конце — порядок прежних колонок не меняется).
    "student_name",
    "student_email",
    "exam_title",
    "attempt_number",
    "grading_status",
    "submitted_at",
    "identity_status",
    "termination_reason",
]
FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def csv_safe(value: object) -> object:
    """Защита от CSV-инъекций: текст, похожий на формулу, экранируется апострофом."""
    if isinstance(value, str) and value.startswith(FORMULA_PREFIXES):
        return f"'{value}"
    return value


async def build_session_reports(
    db: AsyncSession, sessions: list[ExamSession]
) -> list[SessionReportResponse]:
    """Отчёты по набору сессий агрегирующими запросами (а не по четыре на сессию)."""
    if not sessions:
        return []
    session_ids = [session.id for session in sessions]
    risks = {
        risk.session_id: risk
        for risk in await db.scalars(
            select(SessionRisk).where(SessionRisk.session_id.in_(session_ids))
        )
    }
    incident_counts: dict[str, dict[str, int]] = {}
    for session_id, incident_status, count in (
        await db.execute(
            select(
                ProctoringIncident.session_id,
                ProctoringIncident.status,
                func.count(ProctoringIncident.id),
            )
            .where(ProctoringIncident.session_id.in_(session_ids))
            .group_by(ProctoringIncident.session_id, ProctoringIncident.status)
        )
    ).all():
        incident_counts.setdefault(session_id, {})[str(incident_status)] = int(count)
    evidence_counts = dict(
        (
            await db.execute(
                select(EvidenceArtifact.session_id, func.count(EvidenceArtifact.id))
                .where(
                    EvidenceArtifact.session_id.in_(session_ids),
                    EvidenceArtifact.status == EvidenceStatus.AVAILABLE,
                    EvidenceArtifact.kind == EvidenceKind.CLIP,
                )
                .group_by(EvidenceArtifact.session_id)
            )
        ).all()
    )
    people = {session.student_id for session in sessions} | {
        session.terminated_by for session in sessions if session.terminated_by
    }
    students = {
        user_id: (full_name, email)
        for user_id, full_name, email in (
            await db.execute(select(User.id, User.full_name, User.email).where(User.id.in_(people)))
        ).all()
    }
    # Последний снимок личности сессии (незавершённая загрузка PENDING — «не пройдена»).
    identity_status: dict[str, str] = {}
    for session_id, check_status in (
        await db.execute(
            select(IdentityCheck.session_id, IdentityCheck.status)
            .where(IdentityCheck.session_id.in_(session_ids))
            .order_by(IdentityCheck.created_at)
        )
    ).all():
        identity_status[session_id] = str(check_status)
    titles = dict(
        (
            await db.execute(
                select(Exam.id, Exam.title).where(
                    Exam.id.in_({session.exam_id for session in sessions})
                )
            )
        ).all()
    )
    reports: list[SessionReportResponse] = []
    for session in sessions:
        risk = risks.get(session.id)
        full_name, email = students.get(session.student_id, (None, None))
        reports.append(
            SessionReportResponse(
                session_id=session.id,
                exam_id=session.exam_id,
                student_id=session.student_id,
                status=session.status,
                started_at=session.started_at,
                submitted_at=session.submitted_at,
                score_earned=(
                    float(session.score_earned) if session.score_earned is not None else None
                ),
                score_possible=(
                    float(session.score_possible) if session.score_possible is not None else None
                ),
                risk_score=float(risk.score) if risk else None,
                risk_profile=risk.profile if risk else None,
                incident_counts=incident_counts.get(session.id, {}),
                evidence_count=int(evidence_counts.get(session.id, 0)),
                student_name=full_name,
                student_email=email,
                exam_title=titles.get(session.exam_id),
                attempt_number=session.attempt_number,
                grading_status=session.grading_status,
                identity_status=identity_status.get(session.id),
                termination_reason=session.termination_reason,
                terminated_by_name=(
                    students.get(session.terminated_by, (None, None))[0]
                    if session.terminated_by
                    else None
                ),
            )
        )
    return reports


@router.get(
    "/reports/sessions/{session_id}",
    response_model=SessionReportResponse,
    responses=error_responses({403: ["EXAM_MANAGE_FORBIDDEN"], 404: ["SESSION_NOT_FOUND"]}),
)
async def session_report(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("reports.read")),
    db: AsyncSession = Depends(get_db),
) -> SessionReportResponse:
    session = await authorize_session(db, principal, session_id, manage=True)
    report = (await build_session_reports(db, [session]))[0]
    add_audit_log(
        db,
        request=request,
        action="report.session_viewed",
        object_type="exam_session",
        object_id=session_id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
    )
    await db.commit()
    return report


async def exam_sessions(db: AsyncSession, exam_id: str) -> list[ExamSession]:
    return list(
        await db.scalars(
            select(ExamSession)
            .where(ExamSession.exam_id == exam_id)
            .order_by(ExamSession.created_at, ExamSession.id)
        )
    )


@router.get(
    "/reports/exams/{exam_id}/sessions",
    response_model=list[SessionReportResponse],
    responses=error_responses({403: ["EXAM_MANAGE_FORBIDDEN"], 404: ["EXAM_NOT_FOUND"]}),
)
async def exam_session_reports(
    exam_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("reports.read")),
    db: AsyncSession = Depends(get_db),
) -> list[SessionReportResponse]:
    """Сводка по всем попыткам экзамена (для выбора сессии и таблицы результатов)."""
    exam = await authorize_exam(db, principal, exam_id, manage=True)
    reports = await build_session_reports(db, await exam_sessions(db, exam.id))
    add_audit_log(
        db,
        request=request,
        action="report.exam_sessions_viewed",
        object_type="exam",
        object_id=exam_id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"rows": len(reports)},
    )
    await db.commit()
    return reports


@router.get(
    "/reports/exams/{exam_id}/stats",
    response_model=ExamStatsResponse,
    responses=error_responses({403: ["EXAM_MANAGE_FORBIDDEN"], 404: ["EXAM_NOT_FOUND"]}),
)
async def exam_statistics(
    exam_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("reports.read")),
    db: AsyncSession = Depends(get_db),
) -> ExamStatsResponse:
    exam = await authorize_exam(db, principal, exam_id, manage=True)
    stats = await exam_stats(db, exam)
    add_audit_log(
        db,
        request=request,
        action="report.exam_stats_viewed",
        object_type="exam",
        object_id=exam_id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
    )
    await db.commit()
    return stats


@router.get(
    "/reports/exams/{exam_id}/export.csv",
    response_class=Response,
    responses={200: {"content": {"text/csv": {}}, "description": "UTF-8 CSV with BOM"}},
)
async def export_exam_report(
    exam_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("reports.read")),
    db: AsyncSession = Depends(get_db),
) -> Response:
    exam = await authorize_exam(db, principal, exam_id, manage=True)
    reports = await build_session_reports(db, await exam_sessions(db, exam.id))
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(CSV_COLUMNS)
    for item in reports:
        writer.writerow(
            [
                item.session_id,
                item.student_id,
                item.status,
                item.score_earned,
                item.score_possible,
                item.risk_score,
                sum(item.incident_counts.values()),
                item.evidence_count,
                csv_safe(item.student_name or ""),
                csv_safe(item.student_email or ""),
                csv_safe(item.exam_title or ""),
                item.attempt_number,
                item.grading_status or "",
                item.submitted_at.isoformat().replace("+00:00", "Z") if item.submitted_at else "",
                item.identity_status or "",
                csv_safe(item.termination_reason or ""),
            ]
        )
    add_audit_log(
        db,
        request=request,
        action="report.exam_exported",
        object_type="exam",
        object_id=exam.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"format": "csv", "rows": len(reports)},
    )
    await db.commit()
    return Response(
        content="﻿" + output.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="exam-{exam.id}.csv"'},
    )
