"""Инциденты: группировка близких событий без потери исходных событий и ответы API.

Группировка выполняется в памяти: один запрос (с блокировкой) выбирает открытые инциденты
сессии, пересекающиеся с окном пачки событий, вместо запроса на каждое событие.
Технические события (камера, микрофон, сеть) образуют отдельные инциденты вида TECHNICAL:
они видны проверяющему, но не попадают в очередь review и не подтверждаются как нарушение
(ТЗ §1, §23). Ручные инциденты проктора (MANUAL) с автоматическими не объединяются.
"""

from collections import defaultdict
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.event_catalog import incident_title, is_technical_event
from app.models import (
    OPEN_INCIDENT_STATUSES,
    Exam,
    ExamSession,
    IncidentEvent,
    IncidentKind,
    IncidentStatus,
    ProctoringEvent,
    ProctoringIncident,
    Severity,
    User,
    uuid_str,
)
from app.schemas import IncidentEventResponse, IncidentResponse
from app.timeutils import utc_now

GROUPING_GAP = timedelta(seconds=15)
SEVERITY_RANK = {
    Severity.TECHNICAL: 0,
    Severity.LOW: 1,
    Severity.MEDIUM: 2,
    Severity.HIGH: 3,
}
REVIEWABLE_STATUSES = frozenset({IncidentStatus.NEEDS_REVIEW, IncidentStatus.INCONCLUSIVE})


def severity_rank(value: str) -> int:
    return SEVERITY_RANK.get(value, 0)  # type: ignore[call-overload]


def is_technical_incident(incident: ProctoringIncident) -> bool:
    return incident.kind == IncidentKind.TECHNICAL or incident.severity == Severity.TECHNICAL


def is_reviewable(incident: ProctoringIncident) -> bool:
    return not is_technical_incident(incident) and incident.status in REVIEWABLE_STATUSES


def _overlaps(incident: ProctoringIncident, start: datetime, end: datetime) -> bool:
    return incident.ended_at >= start - GROUPING_GAP and incident.started_at <= end + GROUPING_GAP


async def group_events_into_incidents(
    db: AsyncSession,
    session_id: str,
    organization_id: str,
    events: list[ProctoringEvent],
) -> tuple[list[ProctoringIncident], list[ProctoringIncident]]:
    """Привязывает события к инцидентам. Возвращает (созданные, обновлённые)."""
    if not events:
        return [], []
    ordered = sorted(events, key=lambda item: (item.started_at, item.sequence_number))
    window_start = ordered[0].started_at - GROUPING_GAP
    window_end = max(item.ended_at or item.started_at for item in ordered) + GROUPING_GAP
    candidates = list(
        await db.scalars(
            select(ProctoringIncident)
            .where(
                ProctoringIncident.session_id == session_id,
                ProctoringIncident.organization_id == organization_id,
                ProctoringIncident.status.in_([str(item) for item in OPEN_INCIDENT_STATUSES]),
                ProctoringIncident.kind.in_([IncidentKind.AUTO, IncidentKind.TECHNICAL]),
                ProctoringIncident.ended_at >= window_start,
                ProctoringIncident.started_at <= window_end,
            )
            .order_by(ProctoringIncident.ended_at)
            .with_for_update()
        )
    )
    pools: dict[bool, list[ProctoringIncident]] = {
        True: [item for item in candidates if is_technical_incident(item)],
        False: [item for item in candidates if not is_technical_incident(item)],
    }
    created: list[ProctoringIncident] = []
    updated: list[ProctoringIncident] = []
    links: list[IncidentEvent] = []
    now = utc_now()
    for event in ordered:
        technical = is_technical_event(event.event_type)
        end = event.ended_at or event.started_at
        # Phone evidence must stay visible even beside other high-severity events.
        phone = event.event_type == "PHONE_DETECTED"
        matches = [
            item
            for item in pools[technical]
            if (item.primary_event_type == "PHONE_DETECTED") == phone
            and _overlaps(item, event.started_at, end)
        ]
        incident = max(matches, key=lambda item: item.ended_at) if matches else None
        if incident is None:
            incident = ProctoringIncident(
                id=uuid_str(),
                organization_id=organization_id,
                session_id=session_id,
                status=IncidentStatus.NEW,
                severity=event.severity,
                title=incident_title(event.event_type),
                primary_event_type=event.event_type,
                kind=IncidentKind.TECHNICAL if technical else IncidentKind.AUTO,
                started_at=event.started_at,
                ended_at=end,
                event_count=0,
                created_at=now,
                updated_at=now,
            )
            pools[technical].append(incident)
            created.append(incident)
        else:
            incident.started_at = min(incident.started_at, event.started_at)
            incident.ended_at = max(incident.ended_at, end)
            # Заголовок и тип следуют самому серьёзному событию: инцидент с PHONE_DETECTED
            # не должен называться «Face Missing».
            if severity_rank(event.severity) > severity_rank(incident.severity):
                incident.severity = event.severity
                incident.primary_event_type = event.event_type
                incident.title = incident_title(event.event_type)
            if incident not in created and incident not in updated:
                updated.append(incident)
        incident.event_count += 1
        incident.updated_at = now
        # NEW → AUTO_GROUPED → NEEDS_REVIEW; технические остаются AUTO_GROUPED: их видно
        # проверяющему, но подтвердить как нарушение нельзя.
        incident.status = IncidentStatus.AUTO_GROUPED if technical else IncidentStatus.NEEDS_REVIEW
        links.append(IncidentEvent(incident_id=incident.id, event_id=event.id, linked_at=now))
    if created:
        db.add_all(created)
        # Инциденты — до связей: без relationship() порядок INSERT не гарантирован, а MySQL
        # проверяет внешние ключи сразу.
        await db.flush()
    db.add_all(links)
    return created, updated


def event_response(event: ProctoringEvent, *, with_payload: bool = True) -> IncidentEventResponse:
    return IncidentEventResponse(
        id=event.id,
        event_type=event.event_type,
        severity=event.severity,
        started_at=event.started_at,
        ended_at=event.ended_at,
        confidence=float(event.confidence) if event.confidence is not None else None,
        quality_score=float(event.quality_score) if event.quality_score is not None else None,
        model_version=event.model_version,
        sequence_number=event.sequence_number,
        source=event.source,
        payload=event.payload_json if with_payload else None,
    )


async def incident_responses(
    db: AsyncSession, incidents: list[ProctoringIncident]
) -> list[IncidentResponse]:
    """Два запроса на весь список: события всех инцидентов и сведения о сессиях."""
    if not incidents:
        return []
    incident_ids = [incident.id for incident in incidents]
    rows = (
        await db.execute(
            select(IncidentEvent.incident_id, ProctoringEvent)
            .join(ProctoringEvent, ProctoringEvent.id == IncidentEvent.event_id)
            .where(IncidentEvent.incident_id.in_(incident_ids))
            .order_by(ProctoringEvent.started_at, ProctoringEvent.sequence_number)
        )
    ).all()
    grouped: dict[str, list[ProctoringEvent]] = defaultdict(list)
    for incident_id, event in rows:
        grouped[incident_id].append(event)
    session_ids = list({incident.session_id for incident in incidents})
    context = {
        session_id: (student_id, full_name, exam_id, exam_title)
        for session_id, student_id, full_name, exam_id, exam_title in (
            await db.execute(
                select(ExamSession.id, User.id, User.full_name, Exam.id, Exam.title)
                .join(User, User.id == ExamSession.student_id)
                .join(Exam, Exam.id == ExamSession.exam_id)
                .where(ExamSession.id.in_(session_ids))
            )
        ).all()
    }
    responses: list[IncidentResponse] = []
    for incident in incidents:
        student_id, student_name, exam_id, exam_title = context.get(
            incident.session_id, (None, None, None, None)
        )
        responses.append(
            IncidentResponse(
                id=incident.id,
                session_id=incident.session_id,
                status=incident.status,
                severity=incident.severity,
                title=incident.title,
                started_at=incident.started_at,
                ended_at=incident.ended_at,
                event_count=incident.event_count,
                events=[event_response(event) for event in grouped.get(incident.id, [])],
                created_at=incident.created_at,
                updated_at=incident.updated_at,
                primary_event_type=incident.primary_event_type,
                kind=incident.kind,
                reviewable=is_reviewable(incident),
                created_by=incident.created_by,
                escalated_to=incident.escalated_to,
                escalated_at=incident.escalated_at,
                escalation_note=incident.escalation_note,
                student_id=student_id,
                student_name=student_name,
                exam_id=exam_id,
                exam_title=exam_title,
            )
        )
    return responses
