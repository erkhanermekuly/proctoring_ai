"""Построение ответов по апелляциям: сводки, детальная карточка для комиссии, evidence."""

from datetime import timedelta

from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.evidence_api import evidence_media_url
from app.identity_sources import identity_summary
from app.incidents import incident_responses
from app.models import (
    Appeal,
    EvidenceArtifact,
    EvidenceKind,
    EvidenceStatus,
    Exam,
    ExamSession,
    IncidentEvent,
    IncidentReview,
    ProctoringIncident,
    User,
)
from app.processing_policy import attempt_profile
from app.schemas_proctoring import (
    AppealDetailResponse,
    AppealEvidenceItem,
    AppealReviewEntry,
    AppealSessionInfo,
    AppealSummaryResponse,
)

EVIDENCE_MARGIN = timedelta(seconds=30)


def appeal_rows_query() -> Select:
    return (
        select(Appeal, ProctoringIncident, Exam.id, Exam.title, User.full_name)
        .join(ProctoringIncident, ProctoringIncident.id == Appeal.incident_id)
        .join(ExamSession, ExamSession.id == Appeal.session_id)
        .join(Exam, Exam.id == ExamSession.exam_id)
        .join(User, User.id == Appeal.student_id)
    )


def summary(
    appeal: Appeal, incident: ProctoringIncident, exam_id: str, exam_title: str, student_name: str
) -> AppealSummaryResponse:
    return AppealSummaryResponse(
        id=appeal.id,
        incident_id=appeal.incident_id,
        session_id=appeal.session_id,
        exam_id=exam_id,
        exam_title=exam_title,
        student_id=appeal.student_id,
        student_name=student_name,
        status=appeal.status,
        rationale=appeal.rationale,
        created_at=appeal.created_at,
        resolved_by=appeal.resolved_by,
        resolved_at=appeal.resolved_at,
        resolution_rationale=appeal.resolution_rationale,
        incident_title=incident.title,
        incident_severity=incident.severity,
        incident_status=incident.status,
        primary_event_type=incident.primary_event_type,
    )


async def appeal_evidence(
    db: AsyncSession,
    incident: ProctoringIncident,
    *,
    organization_id: str,
    user_id: str,
) -> list[AppealEvidenceItem]:
    """Клипы инцидента: по триггерным событиям или по пересечению интервала (±30 с)."""
    event_ids = set(
        await db.scalars(
            select(IncidentEvent.event_id).where(IncidentEvent.incident_id == incident.id)
        )
    )
    artifacts = await db.scalars(
        select(EvidenceArtifact)
        .where(
            EvidenceArtifact.session_id == incident.session_id,
            EvidenceArtifact.status == EvidenceStatus.AVAILABLE,
            EvidenceArtifact.kind == EvidenceKind.CLIP,
        )
        .order_by(EvidenceArtifact.started_at)
    )
    items: list[AppealEvidenceItem] = []
    for artifact in artifacts:
        linked = bool(event_ids & set(artifact.trigger_event_ids or []))
        overlaps = (
            artifact.started_at <= incident.ended_at + EVIDENCE_MARGIN
            and artifact.ended_at >= incident.started_at - EVIDENCE_MARGIN
        )
        if not (linked or overlaps):
            continue
        url, expires_at = evidence_media_url(
            artifact, organization_id=organization_id, user_id=user_id
        )
        items.append(
            AppealEvidenceItem(
                id=artifact.id,
                media_type=artifact.media_type,
                codec=artifact.codec,
                duration_ms=artifact.duration_ms,
                size_bytes=artifact.size_bytes,
                started_at=artifact.started_at,
                ended_at=artifact.ended_at,
                status=artifact.status,
                url=url,
                url_expires_at=expires_at,
            )
        )
    return items


async def appeal_detail(
    db: AsyncSession,
    appeal: Appeal,
    incident: ProctoringIncident,
    *,
    organization_id: str,
    user_id: str,
) -> AppealDetailResponse:
    session, exam_title, student_name = (
        await db.execute(
            select(ExamSession, Exam.title, User.full_name)
            .join(Exam, Exam.id == ExamSession.exam_id)
            .join(User, User.id == ExamSession.student_id)
            .where(ExamSession.id == appeal.session_id)
        )
    ).one()
    reviews = [
        AppealReviewEntry(
            id=review.id,
            reviewer_id=review.reviewer_id,
            reviewer_name=reviewer_name,
            decision=review.decision,
            rationale=review.rationale,
            previous_status=review.previous_status,
            created_at=review.created_at,
        )
        for review, reviewer_name in (
            await db.execute(
                select(IncidentReview, User.full_name)
                .join(User, User.id == IncidentReview.reviewer_id)
                .where(IncidentReview.incident_id == incident.id)
                .order_by(IncidentReview.created_at)
            )
        ).all()
    ]
    evidence = await appeal_evidence(db, incident, organization_id=organization_id, user_id=user_id)
    base = summary(appeal, incident, session.exam_id, exam_title, student_name)
    return AppealDetailResponse(
        **base.model_dump(),
        incident=(await incident_responses(db, [incident]))[0],
        reviews=reviews,
        evidence=evidence,
        processing_profile=attempt_profile(session),
        identity_source=(await identity_summary(db, session)).source,
        session=AppealSessionInfo(
            id=session.id,
            exam_id=session.exam_id,
            exam_title=exam_title,
            status=session.status,
            attempt_number=session.attempt_number,
            started_at=session.started_at,
            submitted_at=session.submitted_at,
        ),
    )
