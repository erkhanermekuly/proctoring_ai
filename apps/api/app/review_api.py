"""Разбор сессий: очередь попыток с инцидентами, сводка одной попытки и протокол (только чтение).

Очередь группирует инциденты по попыткам (одна строка — одна сессия) в области доступа
проверяющего (``accessible_exam_filter``: владелец, сотрудник экзамена или надзор). Технические
инциденты (камера, микрофон, сеть) нарушением не являются и в очередь не попадают, но в
сводке сессии считаются отдельно. Решения по инцидентам принимаются существующими
эндпоинтами ``/incidents/{id}/review`` и ``/incidents/{id}/escalate``; здесь — только чтение.

Балл за тест в сводке виден только тем, кто может смотреть результаты экзамена (управление
экзаменом и ``reports.read`` или ``exams.grade``); проктору — ``null``.
"""

import csv
import io
from collections import defaultdict
from datetime import datetime
from typing import Any, Literal

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import ColumnElement, and_, exists, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased, raiseload

from app.accounts import groups_by_user
from app.audit import add_audit_log
from app.authz import accessible_exam_filter, authorize_session, can_manage_exam
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.event_catalog import EVENT_TYPES
from app.identity_sources import IdentitySummary, identity_summary
from app.incidents import severity_rank
from app.models import (
    Exam,
    ExamSession,
    IncidentEvent,
    IncidentKind,
    IncidentReview,
    IncidentStatus,
    ProctoringEvent,
    ProctoringIncident,
    SessionRisk,
    Severity,
    User,
)
from app.processing_policy import attempt_profile
from app.proctoring_mode import session_mode
from app.reports_api import csv_safe
from app.schemas import UserGroupRef
from app.schemas_exams import error_responses
from app.score_release import is_awaiting_review

router = APIRouter(tags=["review"])

ReviewBucket = Literal["needs_review", "inconclusive", "escalated", "resolved", "all"]
PENDING_STATUSES = (IncidentStatus.NEEDS_REVIEW, IncidentStatus.INCONCLUSIVE)
DECIDED_STATUSES = (
    IncidentStatus.CONFIRMED,
    IncidentStatus.REJECTED,
    IncidentStatus.RESOLVED,
    IncidentStatus.APPEALED,
)
# Как в мониторинге: эскалированный инцидент ждёт, пока его не отклонили и не закрыли.
ESCALATION_CLOSED_STATUSES = (IncidentStatus.REJECTED, IncidentStatus.RESOLVED)
PROTOCOL_COLUMNS = [
    "student_name",
    "exam_title",
    "attempt_number",
    "offset_from_start",
    "started_at",
    "ended_at",
    "event_type",
    "kind",
    "severity",
    "status",
    "event_count",
    "max_confidence",
    "escalated_to",
    "decision",
    "decision_rationale",
    "reviewer_name",
    "decided_at",
]


class ReviewCounts(BaseModel):
    """Инциденты попытки по статусам; ``pending`` — ждут решения (NEEDS_REVIEW + INCONCLUSIVE)."""

    total: int = 0
    pending: int = 0
    needs_review: int = 0
    inconclusive: int = 0
    confirmed: int = 0
    rejected: int = 0
    resolved: int = 0
    appealed: int = 0
    escalated: int = 0
    # Технические инциденты не входят в ``total``: это не нарушения.
    technical: int = 0


class ReviewSessionRow(BaseModel):
    session_id: str
    exam_id: str
    exam_title: str
    exam_starts_at: datetime
    student_id: str
    student_name: str
    groups: list[UserGroupRef] = Field(default_factory=list)
    attempt_number: int
    session_status: str
    started_at: datetime | None
    submitted_at: datetime | None
    # None — риск ещё не рассчитывался, а не «нулевой риск».
    risk_score: float | None
    proctoring_mode: str
    # Инциденты, подходящие под фильтр очереди.
    matched_incidents: int
    counts: ReviewCounts
    # Самый серьёзный подходящий инцидент (при равенстве — более поздний).
    top_severity: str | None = None
    top_event_type: str | None = None
    last_incident_at: datetime | None = None


class ReviewDecision(BaseModel):
    """Последнее решение по инциденту (история хранится в incident_reviews)."""

    incident_id: str
    decision: str
    rationale: str
    reviewer_id: str
    reviewer_name: str | None
    created_at: datetime


class ReviewSessionDetail(ReviewSessionRow):
    exam_ends_at: datetime
    duration_minutes: int
    server_deadline: datetime | None
    risk_profile: str | None
    grading_status: str | None
    # Балл виден только тем, кто может смотреть результаты экзамена.
    score_visible: bool
    score_earned: float | None
    score_possible: float | None
    decisions: list[ReviewDecision] = Field(default_factory=list)
    # Замороженный профиль: в локальных профилях записи не бывает, её отсутствие — не пропуск.
    processing_profile: str
    identity: IdentitySummary
    # Студент сдал и не видит балл, пока остаются эпизоды без решения (app.score_release).
    score_awaits_review: bool = False


def academic(incident: Any = ProctoringIncident) -> ColumnElement[bool]:
    """Не технический инцидент (технические не подтверждаются как нарушение)."""
    return and_(incident.kind != IncidentKind.TECHNICAL, incident.severity != Severity.TECHNICAL)


def bucket_condition(bucket: ReviewBucket) -> ColumnElement[bool] | None:
    if bucket == "needs_review":
        return ProctoringIncident.status == IncidentStatus.NEEDS_REVIEW
    if bucket == "inconclusive":
        return ProctoringIncident.status == IncidentStatus.INCONCLUSIVE
    if bucket == "escalated":
        return and_(
            ProctoringIncident.escalated_to.is_not(None),
            ProctoringIncident.status.not_in([str(item) for item in ESCALATION_CLOSED_STATUSES]),
        )
    if bucket == "resolved":
        # Разбор завершён: решения есть, и ни один инцидент попытки не ждёт решения.
        other = aliased(ProctoringIncident)
        return and_(
            ProctoringIncident.status.in_([str(item) for item in DECIDED_STATUSES]),
            ~exists(
                select(other.id).where(
                    other.session_id == ProctoringIncident.session_id,
                    other.status.in_([str(item) for item in PENDING_STATUSES]),
                    academic(other),
                )
            ),
        )
    return None


def event_types_filter(value: str | None) -> list[str]:
    if not value:
        return []
    items = [item.strip() for item in value.split(",") if item.strip()]
    unknown = [item for item in items if item not in EVENT_TYPES]
    if unknown:
        raise api_error(422, "EVENT_TYPE_UNKNOWN", "Unknown event type", values=unknown)
    return items


def is_academic(incident: ProctoringIncident) -> bool:
    return incident.kind != IncidentKind.TECHNICAL and incident.severity != Severity.TECHNICAL


def count_incidents(incidents: list[ProctoringIncident]) -> ReviewCounts:
    counts = ReviewCounts()
    for incident in incidents:
        if not is_academic(incident):
            counts.technical += 1
            continue
        counts.total += 1
        status = str(incident.status)
        if status == IncidentStatus.NEEDS_REVIEW:
            counts.needs_review += 1
        elif status == IncidentStatus.INCONCLUSIVE:
            counts.inconclusive += 1
        elif status == IncidentStatus.CONFIRMED:
            counts.confirmed += 1
        elif status == IncidentStatus.REJECTED:
            counts.rejected += 1
        elif status == IncidentStatus.RESOLVED:
            counts.resolved += 1
        elif status == IncidentStatus.APPEALED:
            counts.appealed += 1
        if incident.escalated_to and status not in ESCALATION_CLOSED_STATUSES:
            counts.escalated += 1
    counts.pending = counts.needs_review + counts.inconclusive
    return counts


def top_incident(incidents: list[ProctoringIncident]) -> ProctoringIncident | None:
    if not incidents:
        return None
    return max(incidents, key=lambda item: (severity_rank(item.severity), item.started_at))


async def session_incidents(
    db: AsyncSession, session_ids: list[str]
) -> dict[str, list[ProctoringIncident]]:
    grouped: dict[str, list[ProctoringIncident]] = defaultdict(list)
    if not session_ids:
        return grouped
    for incident in await db.scalars(
        select(ProctoringIncident)
        .where(ProctoringIncident.session_id.in_(session_ids))
        .order_by(ProctoringIncident.started_at, ProctoringIncident.id)
    ):
        grouped[incident.session_id].append(incident)
    return grouped


@router.get(
    "/review/sessions",
    response_model=list[ReviewSessionRow],
    responses=error_responses({422: ["EVENT_TYPE_UNKNOWN"]}),
)
async def review_queue(
    response: Response,
    bucket: ReviewBucket = Query(default="needs_review"),
    exam_id: str | None = Query(default=None, max_length=36),
    event_type: str | None = Query(default=None, max_length=400),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0, le=100_000),
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> list[ReviewSessionRow]:
    """Попытки с инцидентами для разбора (строка — сессия); общее число — в X-Total-Count."""
    event_types = event_types_filter(event_type)
    conditions: list[ColumnElement[bool]] = [
        ProctoringIncident.organization_id == principal.organization_id,
        accessible_exam_filter(principal),
        academic(),
    ]
    condition = bucket_condition(bucket)
    if condition is not None:
        conditions.append(condition)
    if exam_id:
        conditions.append(Exam.id == exam_id)
    if event_types:
        conditions.append(
            exists(
                select(IncidentEvent.event_id)
                .join(ProctoringEvent, ProctoringEvent.id == IncidentEvent.event_id)
                .where(
                    IncidentEvent.incident_id == ProctoringIncident.id,
                    ProctoringEvent.event_type.in_(event_types),
                )
            )
        )
    last_activity = func.max(ProctoringIncident.updated_at).label("last_activity")
    matched = (
        select(
            ProctoringIncident.session_id.label("session_id"),
            last_activity,
            func.count(ProctoringIncident.id).label("matched"),
        )
        .join(ExamSession, ExamSession.id == ProctoringIncident.session_id)
        .join(Exam, Exam.id == ExamSession.exam_id)
        .where(*conditions)
        .group_by(ProctoringIncident.session_id)
    )
    total = await db.scalar(select(func.count()).select_from(matched.subquery()))
    response.headers["X-Total-Count"] = str(int(total or 0))
    page = (
        await db.execute(
            matched.order_by(last_activity.desc(), ProctoringIncident.session_id)
            .limit(limit)
            .offset(offset)
        )
    ).all()
    if not page:
        return []
    session_ids = [row.session_id for row in page]
    matched_counts = {row.session_id: int(row.matched) for row in page}
    rows = {
        session.id: (session, full_name, title, starts_at, score)
        for session, full_name, title, starts_at, score in (
            await db.execute(
                select(ExamSession, User.full_name, Exam.title, Exam.starts_at, SessionRisk.score)
                .join(User, User.id == ExamSession.student_id)
                .join(Exam, Exam.id == ExamSession.exam_id)
                .outerjoin(SessionRisk, SessionRisk.session_id == ExamSession.id)
                .where(ExamSession.id.in_(session_ids))
            )
        ).all()
    }
    incidents = await session_incidents(db, session_ids)
    matching_ids = set(
        await db.scalars(
            select(ProctoringIncident.id)
            .join(ExamSession, ExamSession.id == ProctoringIncident.session_id)
            .join(Exam, Exam.id == ExamSession.exam_id)
            .where(ProctoringIncident.session_id.in_(session_ids), *conditions)
        )
    )
    groups = await groups_by_user(db, [row[0].student_id for row in rows.values()])
    result: list[ReviewSessionRow] = []
    for session_id in session_ids:
        if session_id not in rows:  # pragma: no cover - сессия есть: инцидент на неё ссылается
            continue
        session, full_name, title, starts_at, score = rows[session_id]
        own = incidents.get(session_id, [])
        chosen = [item for item in own if item.id in matching_ids]
        top = top_incident(chosen)
        result.append(
            ReviewSessionRow(
                session_id=session.id,
                exam_id=session.exam_id,
                exam_title=title,
                exam_starts_at=starts_at,
                student_id=session.student_id,
                student_name=full_name,
                groups=groups.get(session.student_id, []),
                attempt_number=session.attempt_number,
                session_status=session.status,
                started_at=session.started_at,
                submitted_at=session.submitted_at,
                risk_score=float(score) if score is not None else None,
                proctoring_mode=session_mode(session),
                matched_incidents=matched_counts[session_id],
                counts=count_incidents(own),
                top_severity=top.severity if top else None,
                top_event_type=top.primary_event_type if top else None,
                last_incident_at=max((item.ended_at for item in chosen), default=None),
            )
        )
    return result


async def latest_decisions(db: AsyncSession, incident_ids: list[str]) -> list[ReviewDecision]:
    if not incident_ids:
        return []
    latest: dict[str, ReviewDecision] = {}
    for review, reviewer_name in (
        await db.execute(
            select(IncidentReview, User.full_name)
            .outerjoin(User, User.id == IncidentReview.reviewer_id)
            .where(IncidentReview.incident_id.in_(incident_ids))
            .order_by(IncidentReview.created_at, IncidentReview.id)
        )
    ).all():
        latest[review.incident_id] = ReviewDecision(
            incident_id=review.incident_id,
            decision=review.decision,
            rationale=review.rationale,
            reviewer_id=review.reviewer_id,
            reviewer_name=reviewer_name,
            created_at=review.created_at,
        )
    return list(latest.values())


async def score_allowed(db: AsyncSession, principal: Principal, exam: Exam) -> bool:
    if not {"reports.read", "exams.grade"} & set(principal.permissions):
        return False
    return await can_manage_exam(db, principal, exam)


@router.get(
    "/review/sessions/{session_id}",
    response_model=ReviewSessionDetail,
    responses=error_responses({404: ["SESSION_NOT_FOUND"]}),
)
async def review_session(
    session_id: str,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> ReviewSessionDetail:
    """Сводка попытки для экрана разбора: студент, группы, экзамен, время, риск, счётчики."""
    session = await authorize_session(db, principal, session_id)
    exam = await db.get(Exam, session.exam_id, options=[raiseload(Exam.questions)])
    student = await db.get(User, session.student_id)
    if exam is None or student is None:  # pragma: no cover - внешние ключи
        raise api_error(404, "SESSION_NOT_FOUND", "Session not found")
    risk = await db.get(SessionRisk, session.id)
    incidents = (await session_incidents(db, [session.id])).get(session.id, [])
    academic_incidents = [item for item in incidents if is_academic(item)]
    top = top_incident(academic_incidents)
    visible = await score_allowed(db, principal, exam)
    groups = await groups_by_user(db, [session.student_id])
    return ReviewSessionDetail(
        session_id=session.id,
        exam_id=exam.id,
        exam_title=exam.title,
        exam_starts_at=exam.starts_at,
        exam_ends_at=exam.ends_at,
        duration_minutes=exam.duration_minutes,
        student_id=student.id,
        student_name=student.full_name,
        groups=groups.get(student.id, []),
        attempt_number=session.attempt_number,
        session_status=session.status,
        started_at=session.started_at,
        submitted_at=session.submitted_at,
        server_deadline=session.server_deadline,
        risk_score=float(risk.score) if risk else None,
        risk_profile=risk.profile if risk else None,
        proctoring_mode=session_mode(session),
        matched_incidents=len(academic_incidents),
        counts=count_incidents(incidents),
        top_severity=top.severity if top else None,
        top_event_type=top.primary_event_type if top else None,
        last_incident_at=max((item.ended_at for item in academic_incidents), default=None),
        grading_status=session.grading_status,
        score_visible=visible,
        score_earned=(
            float(session.score_earned) if visible and session.score_earned is not None else None
        ),
        score_possible=(
            float(session.score_possible)
            if visible and session.score_possible is not None
            else None
        ),
        decisions=await latest_decisions(db, [item.id for item in incidents]),
        processing_profile=attempt_profile(session),
        identity=await identity_summary(db, session),
        score_awaits_review=await is_awaiting_review(db, session),
    )


def offset_text(start: datetime | None, moment: datetime) -> str:
    if start is None:
        return ""
    seconds = max(0, int((moment - start).total_seconds()))
    return f"{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}"


def iso(value: datetime | None) -> str:
    return value.isoformat().replace("+00:00", "Z") if value else ""


@router.get(
    "/review/sessions/{session_id}/protocol.csv",
    response_class=Response,
    responses={
        200: {"content": {"text/csv": {}}, "description": "UTF-8 CSV with BOM"},
        **error_responses({404: ["SESSION_NOT_FOUND"]}),
    },
)
async def review_protocol(
    session_id: str,
    request: Request,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Протокол разбора: инциденты попытки по времени с последним решением и его автором."""
    session = await authorize_session(db, principal, session_id)
    exam = await db.get(Exam, session.exam_id, options=[raiseload(Exam.questions)])
    student = await db.get(User, session.student_id)
    incidents = (await session_incidents(db, [session.id])).get(session.id, [])
    decisions = {
        item.incident_id: item
        for item in await latest_decisions(db, [incident.id for incident in incidents])
    }
    confidences: dict[str, float | None] = {}
    if incidents:
        confidences = dict(
            (
                await db.execute(
                    select(IncidentEvent.incident_id, func.max(ProctoringEvent.confidence))
                    .join(ProctoringEvent, ProctoringEvent.id == IncidentEvent.event_id)
                    .where(IncidentEvent.incident_id.in_([item.id for item in incidents]))
                    .group_by(IncidentEvent.incident_id)
                )
            ).all()
        )
    output = io.StringIO()
    writer = csv.writer(output)
    writer.writerow(PROTOCOL_COLUMNS)
    for incident in incidents:
        decision = decisions.get(incident.id)
        confidence = confidences.get(incident.id)
        writer.writerow(
            [
                csv_safe(student.full_name if student else ""),
                csv_safe(exam.title if exam else ""),
                session.attempt_number,
                offset_text(session.started_at, incident.started_at),
                iso(incident.started_at),
                iso(incident.ended_at),
                incident.primary_event_type or "",
                incident.kind,
                incident.severity,
                incident.status,
                incident.event_count,
                f"{float(confidence):.2f}" if confidence is not None else "",
                incident.escalated_to or "",
                decision.decision if decision else "",
                csv_safe(decision.rationale) if decision else "",
                csv_safe(decision.reviewer_name or "") if decision else "",
                iso(decision.created_at) if decision else "",
            ]
        )
    add_audit_log(
        db,
        request=request,
        action="report.session_viewed",
        object_type="exam_session",
        object_id=session.id,
        organization_id=principal.organization_id,
        actor_id=principal.user.id,
        new_values={"format": "csv", "kind": "review_protocol", "rows": len(incidents)},
    )
    await db.commit()
    return Response(
        content="﻿" + output.getvalue(),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="review-protocol-{session.id}.csv"'},
    )
