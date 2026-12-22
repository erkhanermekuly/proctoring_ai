"""Приём событий прокторинга и серверный риск сессии.

Маршруты evidence, инцидентов и управления сессией (сообщения, ручные инциденты,
эскалация, завершение) вынесены в отдельные модули и подключаются к этому router'у —
app.main регистрирует только его.
"""

from collections.abc import Set
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.authz import authorize_session, owned_session
from app.broker import iso_z, publish_session_event, publish_to_both
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.event_catalog import (
    AI_EVENT_DETECTORS,
    CLIENT_EVENT_TYPES,
    EVENT_SEVERITY,
    MODEL_VERSIONS_BY_POLICY,
    TECHNICAL_EVENT_TYPES,
)
from app.evidence_api import router as evidence_router
from app.incident_api import router as incident_router
from app.incidents import group_events_into_incidents
from app.metrics import record_events_ingested, record_incident_created
from app.models import (
    ProctoringEvent,
    RiskSnapshot,
    SessionRisk,
    SessionStatus,
    Severity,
    uuid_str,
)
from app.processing_policy import local_processing
from app.proctor_control_api import router as control_router
from app.recording_api import router as recording_router
from app.risk_engine import calculate_risk
from app.schemas import (
    EventBatchRequest,
    EventBatchResponse,
    LocalEventInput,
    ProctoringEventInput,
    SessionRiskResponse,
)
from app.session_rules import (
    disabled_ai_event_types,
    disabled_monitoring_events,
    ensure_session_accepts_writes,
    resume_after_offline,
    snapshot_risk_profile,
    snapshot_risk_weights,
)
from app.session_runtime_api import last_confirmed_sequence
from app.timeutils import as_utc, utc_now

router = APIRouter(tags=["proctoring"])
RISK_WINDOW = timedelta(seconds=60)
# Снимок риска для аналитики — не чаще раза в 10 с на сессию, кроме заметного изменения.
SNAPSHOT_MIN_INTERVAL = timedelta(seconds=10)
SNAPSHOT_MIN_DELTA = 0.05
HEARTBEAT_TOUCH_INTERVAL = timedelta(seconds=5)


def _out_of_range(
    started_at: datetime, ended_at: datetime | None, earliest: datetime, latest: datetime
) -> bool:
    started = as_utc(started_at)
    if started < earliest or started > latest:
        return True
    return ended_at is not None and as_utc(ended_at) > latest


def _validate_batch(
    payload: EventBatchRequest,
    earliest: datetime,
    latest: datetime,
    allowed: Set[str] = CLIENT_EVENT_TYPES,
) -> None:
    events = payload.events
    unknown = [item.sequence_number for item in events if item.event_type not in allowed]
    if unknown:
        raise api_error(422, "EVENT_TYPE_UNKNOWN", "Unknown event type", sequence_numbers=unknown)
    sequences = [item.sequence_number for item in events]
    if len(set(sequences)) != len(sequences):
        raise api_error(422, "EVENT_SEQUENCE_DUPLICATE", "Duplicate sequence in batch")
    bad = [
        item.sequence_number
        for item in events
        if _out_of_range(item.started_at, item.ended_at, earliest, latest)
    ]
    if bad:
        # Клиент перепривязывает часы к server_time и откладывает в карантин только эти
        # события, не блокируя остальную очередь.
        raise api_error(
            422,
            "EVENT_TIMESTAMP_OUT_OF_RANGE",
            "Event timestamp is outside of the accepted window",
            server_time=iso_z(utc_now()),
            sequence_numbers=bad,
            earliest_allowed=iso_z(earliest),
            latest_allowed=iso_z(latest),
        )


async def _update_risk(
    db: AsyncSession,
    *,
    session_id: str,
    organization_id: str,
    profile: str,
    allow_copy_paste: bool,
    new_events: list[ProctoringEvent],
    now: datetime,
    risk_weights: dict[str, float] | None = None,
) -> SessionRisk:
    current = await db.get(SessionRisk, session_id)
    academic = [item for item in new_events if item.event_type not in TECHNICAL_EVENT_TYPES]
    technical = {item.event_type for item in new_events if item.event_type in TECHNICAL_EVENT_TYPES}
    if current is not None and not academic:
        # Технические события академический риск не меняют (ТЗ §15): только список.
        current.technical_json = sorted(set(current.technical_json or []) | technical)
        current.updated_at = now
        return current
    latest = max(item.started_at for item in academic) if academic else now
    window = (
        await db.execute(
            select(
                ProctoringEvent.event_type,
                ProctoringEvent.confidence,
                ProctoringEvent.quality_score,
            ).where(
                ProctoringEvent.session_id == session_id,
                ProctoringEvent.started_at >= latest - RISK_WINDOW,
                ProctoringEvent.started_at <= latest,
                ProctoringEvent.sequence_number > 0,
            )
        )
    ).all()
    result = calculate_risk(
        window,
        float(current.score or 0) if current is not None else 0.0,
        profile,
        (current.factors_json or []) if current is not None else [],
        ignored_types=frozenset({"COPY_PASTE"}) if allow_copy_paste else frozenset(),
        weights=risk_weights,
    )
    last_snapshot = (
        await db.execute(
            select(RiskSnapshot.created_at, RiskSnapshot.score)
            .where(RiskSnapshot.session_id == session_id)
            .order_by(RiskSnapshot.created_at.desc())
            .limit(1)
        )
    ).first()
    if (
        last_snapshot is None
        or now - last_snapshot.created_at >= SNAPSHOT_MIN_INTERVAL
        or abs(result.score - float(last_snapshot.score)) >= SNAPSHOT_MIN_DELTA
    ):
        db.add(
            RiskSnapshot(
                session_id=session_id,
                score=result.score,
                academic_raw=result.academic_raw,
                profile=result.profile,
                rule_version=result.version,
                factors_json=result.factors,
                created_at=now,
            )
        )
    if current is None:
        # Добавляется после всех запросов: autoflush не должен вставить неполную строку.
        current = SessionRisk(session_id=session_id, organization_id=organization_id)
        db.add(current)
    current.score, current.academic_raw = result.score, result.academic_raw
    current.profile, current.rule_version = result.profile, result.version
    current.factors_json = result.factors
    current.technical_json = sorted(set(current.technical_json or []) | technical)
    current.updated_at = now
    return current


def _risk_payload(risk: SessionRisk) -> dict:
    return {
        "score": float(risk.score),
        "profile": risk.profile,
        "rule_version": risk.rule_version,
        "factors": risk.factors_json,
        "technical_events": risk.technical_json,
    }


@router.post("/sessions/{session_id}/events", response_model=EventBatchResponse)
async def ingest_events(
    session_id: str,
    payload: LocalEventInput | EventBatchRequest,
    principal: Principal = Depends(require_permission("sessions.self")),
    db: AsyncSession = Depends(get_db),
) -> EventBatchResponse:
    settings = get_settings()
    organization_id = principal.organization_id
    session = await owned_session(db, session_id, principal, lock=True)
    local_event = payload if isinstance(payload, LocalEventInput) else None
    if local_processing(session.processing_profile):
        if not local_event or local_event.policy_version != session.policy_version:
            raise api_error(422, "LOCAL_EVENT_REQUIRED", "Use the frozen local event schema")
        if session.started_at is None:
            raise api_error(409, "SESSION_NOT_STARTED", "Attempt has not started")
        started = as_utc(session.started_at) + timedelta(milliseconds=local_event.offset_ms)
        payload = EventBatchRequest(
            events=[
                ProctoringEventInput(
                    sequence_number=local_event.seq,
                    event_type=local_event.event_type,
                    # Источник определяет сервер по типу события, а не клиент.
                    source="client_ai"
                    if local_event.event_type in AI_EVENT_DETECTORS
                    else "browser",
                    started_at=started,
                    ended_at=started + timedelta(milliseconds=local_event.duration_ms),
                    model_version=local_event.model_version,
                    payload=local_event.model_dump(),
                )
            ]
        )
    elif local_event or local_processing(settings.processing_profile):
        raise api_error(409, "POLICY_CONFLICT", "Event profile differs from the attempt profile")
    now = utc_now()
    existing = {
        sequence: (event_id, event_type, started_at, details)
        for sequence, event_id, event_type, started_at, details in (
            await db.execute(
                select(
                    ProctoringEvent.sequence_number,
                    ProctoringEvent.id,
                    ProctoringEvent.event_type,
                    ProctoringEvent.started_at,
                    ProctoringEvent.payload_json,
                ).where(
                    ProctoringEvent.session_id == session_id,
                    ProctoringEvent.sequence_number.in_(
                        [item.sequence_number for item in payload.events]
                    ),
                )
            )
        ).all()
    }
    for item in payload.events:
        stored = existing.get(item.sequence_number)
        if stored is not None and (
            stored[1] != item.event_type
            or as_utc(stored[2]) != as_utc(item.started_at)
            or (local_event is not None and stored[3] != item.payload)
        ):
            # Клиент начал нумерацию заново (другой браузер, очищенное хранилище):
            # молчаливый пропуск потерял бы события, поэтому сообщаем последний номер.
            raise api_error(
                409,
                "EVENT_SEQUENCE_CONFLICT",
                "Sequence number is already used by another event",
                last_confirmed_sequence=await last_confirmed_sequence(db, session_id),
            )
    event_ids = {str(sequence): stored[0] for sequence, stored in existing.items()}
    if len(existing) == len(payload.events):
        # Повтор уже принятой пачки идемпотентен и после дедлайна/сдачи (ответ потерялся).
        return EventBatchResponse(
            accepted=0,
            last_confirmed_sequence=await last_confirmed_sequence(db, session_id),
            event_ids=event_ids,
            server_time=now,
        )
    resumed = await resume_after_offline(db, session, now)
    ensure_session_accepts_writes(session, "Session is not accepting events")
    earliest = (session.started_at or now) - timedelta(
        minutes=settings.event_past_tolerance_minutes
    )
    _validate_batch(
        payload,
        earliest,
        now + timedelta(seconds=settings.event_clock_skew_seconds),
        # Закрытая схема уже сверила тип события с версией политики попытки.
        MODEL_VERSIONS_BY_POLICY[local_event.policy_version].keys()
        if local_event
        else CLIENT_EVENT_TYPES,
    )
    forbidden = disabled_ai_event_types(session) | disabled_monitoring_events(session)
    rejected = [
        item.sequence_number
        for item in payload.events
        if item.sequence_number not in existing and item.event_type in forbidden
    ]
    if rejected:
        # The outbox quarantines these sequence numbers and retries the allowed events.
        # Reject atomically: disabled signals never enter risk, incidents or evidence.
        raise api_error(
            422,
            "EVENT_DETECTOR_DISABLED",
            "The event detector is disabled for this attempt",
            sequence_numbers=rejected,
        )
    snapshot = session.policy_snapshot or {}
    profile = snapshot_risk_profile(session)
    risk_weights = snapshot_risk_weights(session)
    allow_copy_paste = bool(snapshot.get("allow_copy_paste", False))
    new_events: list[ProctoringEvent] = []
    for item in payload.events:
        stored = existing.get(item.sequence_number)
        if stored is not None:
            continue
        new_events.append(
            ProctoringEvent(
                id=uuid_str(),
                organization_id=organization_id,
                session_id=session_id,
                sequence_number=item.sequence_number,
                event_type=item.event_type,
                source=item.source,
                started_at=as_utc(item.started_at),
                ended_at=as_utc(item.ended_at) if item.ended_at else None,
                confidence=item.confidence,
                quality_score=item.quality_score,
                severity=EVENT_SEVERITY[item.event_type],
                model_version=item.model_version,
                payload_json=item.payload,
                created_at=now,
            )
        )
    if not new_events:
        return EventBatchResponse(
            accepted=0,
            last_confirmed_sequence=await last_confirmed_sequence(db, session_id),
            event_ids=event_ids,
            server_time=now,
        )
    # Приём событий — тоже признак живой сессии (heartbeat мог не дойти).
    if session.status == SessionStatus.IN_PROGRESS and (
        session.last_heartbeat_at is None
        or now - session.last_heartbeat_at > HEARTBEAT_TOUCH_INTERVAL
    ):
        session.last_heartbeat_at = now
    db.add_all(new_events)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise api_error(
            409,
            "EVENT_SEQUENCE_CONFLICT",
            "Concurrent batch used the same sequence numbers",
            last_confirmed_sequence=None,
        ) from None
    created, updated = await group_events_into_incidents(
        db, session_id, organization_id, new_events
    )
    risk = await _update_risk(
        db,
        session_id=session_id,
        organization_id=organization_id,
        profile=profile,
        allow_copy_paste=allow_copy_paste,
        new_events=new_events,
        now=now,
        risk_weights=risk_weights,
    )
    risk_payload = _risk_payload(risk)
    # При объединении событий основной тип инцидента может остаться прежним.
    for event in reversed(new_events):
        if event.event_type in {"MULTIPLE_FACES", "IDENTITY_MISMATCH"}:
            risk_payload["face_alert"] = event.event_type
            break
    incident_messages = [
        (
            "incident.created",
            item.id,
            item.status,
            item.severity,
            item.primary_event_type,
            item.kind,
        )
        for item in created
    ] + [
        (
            "incident.updated",
            item.id,
            item.status,
            item.severity,
            item.primary_event_type,
            item.kind,
        )
        for item in updated
    ]
    event_ids.update({str(item.sequence_number): item.id for item in new_events})
    technical = sorted(
        {item.event_type for item in new_events if item.severity == Severity.TECHNICAL}
    )
    await db.commit()
    record_events_ingested(item.event_type for item in new_events)
    for _, _, _, _, _, kind in incident_messages[: len(created)]:
        record_incident_created(str(kind))
    # Риск и инциденты — только в канал проверяющих; студент не должен подстраивать
    # поведение под скор в реальном времени.
    await publish_session_event(session_id, "risk.updated", risk_payload, audience="review")
    if resumed is not None:
        await publish_to_both(
            session_id,
            "session.status",
            {"status": str(session.status), "server_deadline": iso_z(session.server_deadline)},
        )
    for message_type, incident_id, status, severity, primary, kind in incident_messages:
        await publish_session_event(
            session_id,
            message_type,
            {
                "incident_id": incident_id,
                "status": status,
                "severity": severity,
                "primary_event_type": primary,
                "kind": kind,
            },
            audience="review",
        )
    if technical:
        await publish_session_event(
            session_id,
            "session.notice",
            {"code": "TECHNICAL_EVENTS", "events": technical},
            audience="student",
        )
    return EventBatchResponse(
        accepted=len(new_events),
        last_confirmed_sequence=await last_confirmed_sequence(db, session_id),
        event_ids=event_ids,
        server_time=now,
    )


@router.get("/sessions/{session_id}/risk", response_model=SessionRiskResponse)
async def get_session_risk(
    session_id: str,
    principal: Principal = Depends(require_permission("proctoring.review")),
    db: AsyncSession = Depends(get_db),
) -> SessionRiskResponse:
    session = await authorize_session(db, principal, session_id)
    risk = await db.get(SessionRisk, session.id)
    if risk is None:
        raise api_error(404, "RISK_NOT_AVAILABLE", "Risk has not been calculated yet")
    return SessionRiskResponse(
        session_id=risk.session_id,
        score=float(risk.score),
        academic_raw=float(risk.academic_raw),
        profile=risk.profile,
        rule_version=risk.rule_version,
        factors=risk.factors_json,
        technical_events=risk.technical_json,
        updated_at=risk.updated_at,
    )


router.include_router(evidence_router)
router.include_router(recording_router)
router.include_router(incident_router)
router.include_router(control_router)
