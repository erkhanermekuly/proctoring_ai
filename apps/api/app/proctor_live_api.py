"""Живая сводка проктора по всем доступным экзаменам (ТЗ §18 ``GET /proctor/live``).

Проктор может вести несколько экзаменов одновременно: сводка показывает, где сейчас идут
попытки, сколько студентов офлайн, сколько открытых и эскалированных инцидентов, и сессии с
наибольшим риском. Риск — сигнал для проверки человеком, а не решение. Подробности и действия —
в мониторинге экзамена (``GET /exams/{id}/sessions``).
"""

from datetime import datetime

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy import and_, case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.authz import accessible_exam_filter
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.models import (
    ACTIVE_SESSION_STATUSES,
    OPEN_INCIDENT_STATUSES,
    OPEN_SESSION_STATUSES,
    Exam,
    ExamSession,
    IncidentKind,
    IncidentStatus,
    ProctoringIncident,
    SessionRisk,
    SessionStatus,
    User,
)
from app.timeutils import utc_now

router = APIRouter(tags=["monitoring"])
# Верхняя граница выборки: сводка — обзор, а не выгрузка (полный список — монитор экзамена).
MAX_LIVE_SESSIONS = 5000
FINAL_INCIDENT_STATUSES = (IncidentStatus.REJECTED, IncidentStatus.RESOLVED)


class LiveExam(BaseModel):
    exam_id: str
    title: str
    starts_at: datetime
    ends_at: datetime
    active_sessions: int
    offline_sessions: int
    waiting_sessions: int
    open_incidents: int
    escalated_incidents: int
    max_risk: float | None


class LiveSession(BaseModel):
    session_id: str
    exam_id: str
    exam_title: str
    student_name: str
    status: str
    risk_score: float | None
    open_incidents: int
    last_heartbeat_at: datetime | None
    server_deadline: datetime | None


class ProctorLiveResponse(BaseModel):
    server_time: datetime
    exams: list[LiveExam]
    sessions: list[LiveSession]
    truncated: bool


@router.get("/proctor/live", response_model=ProctorLiveResponse)
async def proctor_live(
    limit: int = Query(default=50, ge=1, le=500),
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> ProctorLiveResponse:
    live_statuses = [str(item) for item in OPEN_SESSION_STATUSES]
    technical = ProctoringIncident.kind == IncidentKind.TECHNICAL
    counts = (
        select(
            ProctoringIncident.session_id.label("session_id"),
            func.sum(
                case(
                    (
                        and_(
                            ProctoringIncident.status.in_(
                                [str(item) for item in OPEN_INCIDENT_STATUSES]
                            ),
                            ~technical,
                        ),
                        1,
                    ),
                    else_=0,
                )
            ).label("open_incidents"),
            func.sum(
                case(
                    (
                        and_(
                            ProctoringIncident.escalated_to.is_not(None),
                            ProctoringIncident.status.not_in(
                                [str(item) for item in FINAL_INCIDENT_STATUSES]
                            ),
                        ),
                        1,
                    ),
                    else_=0,
                )
            ).label("escalated_incidents"),
        )
        .join(ExamSession, ExamSession.id == ProctoringIncident.session_id)
        # Только своя организация: иначе каждый опрос агрегировал бы инциденты всех живых
        # сессий всех организаций (индекс ix_sessions_org_status_deadline).
        .where(
            ExamSession.organization_id == principal.organization_id,
            ExamSession.status.in_(live_statuses),
        )
        .group_by(ProctoringIncident.session_id)
        .subquery()
    )
    rows = (
        await db.execute(
            select(
                ExamSession.id,
                ExamSession.status,
                ExamSession.last_heartbeat_at,
                ExamSession.server_deadline,
                Exam.id,
                Exam.title,
                Exam.starts_at,
                Exam.ends_at,
                User.full_name,
                SessionRisk.score,
                func.coalesce(counts.c.open_incidents, 0),
                func.coalesce(counts.c.escalated_incidents, 0),
            )
            .join(Exam, Exam.id == ExamSession.exam_id)
            .join(User, User.id == ExamSession.student_id)
            .outerjoin(SessionRisk, SessionRisk.session_id == ExamSession.id)
            .outerjoin(counts, counts.c.session_id == ExamSession.id)
            .where(
                ExamSession.organization_id == principal.organization_id,
                ExamSession.status.in_(live_statuses),
                accessible_exam_filter(principal),
            )
            .order_by(SessionRisk.score.is_(None), SessionRisk.score.desc(), ExamSession.id)
            .limit(MAX_LIVE_SESSIONS + 1)
        )
    ).all()
    truncated = len(rows) > MAX_LIVE_SESSIONS
    rows = rows[:MAX_LIVE_SESSIONS]

    exams: dict[str, LiveExam] = {}
    sessions: list[LiveSession] = []
    for (
        session_id,
        session_status,
        heartbeat,
        deadline,
        exam_id,
        title,
        starts_at,
        ends_at,
        full_name,
        score,
        open_count,
        escalated_count,
    ) in rows:
        risk = float(score) if score is not None else None
        summary = exams.get(exam_id)
        if summary is None:
            summary = LiveExam(
                exam_id=exam_id,
                title=title,
                starts_at=starts_at,
                ends_at=ends_at,
                active_sessions=0,
                offline_sessions=0,
                waiting_sessions=0,
                open_incidents=0,
                escalated_incidents=0,
                max_risk=None,
            )
            exams[exam_id] = summary
        if session_status in ACTIVE_SESSION_STATUSES:
            summary.active_sessions += 1
        elif session_status != SessionStatus.SUBMITTING:
            summary.waiting_sessions += 1
        if session_status == SessionStatus.TEMP_OFFLINE:
            summary.offline_sessions += 1
        summary.open_incidents += int(open_count or 0)
        summary.escalated_incidents += int(escalated_count or 0)
        if risk is not None and (summary.max_risk is None or risk > summary.max_risk):
            summary.max_risk = risk
        if len(sessions) < limit and session_status in ACTIVE_SESSION_STATUSES:
            sessions.append(
                LiveSession(
                    session_id=session_id,
                    exam_id=exam_id,
                    exam_title=title,
                    student_name=full_name,
                    status=str(session_status),
                    risk_score=risk,
                    open_incidents=int(open_count or 0),
                    last_heartbeat_at=heartbeat,
                    server_deadline=deadline,
                )
            )
    ordered = sorted(
        exams.values(),
        key=lambda item: (-item.offline_sessions, -item.open_incidents, item.ends_at, item.title),
    )
    return ProctorLiveResponse(
        server_time=utc_now(), exams=ordered, sessions=sessions, truncated=truncated
    )
