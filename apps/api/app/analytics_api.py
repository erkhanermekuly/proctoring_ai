"""Аналитика прокторинга и состояние ИИ-контура (только чтение).

- ``GET /reports/overview`` — сводка по попыткам за период в области отчётов пользователя
  (как у остальных отчётов: экзамены, которыми он управляет, надзору — все экзамены
  организации): KPI, отметки ИИ по типам, недельная динамика на 100 попыток, решения по
  отметкам и «топ рисков» экзамен × группа. Попытка относится к периоду по началу
  (``started_at``); отметки и нарушения — к периоду своей попытки.
- ``GET /admin/ai/status`` — реальное состояние ИИ-контура организации: проверки
  зависимостей, серверная модель лица, версия правил риска, датчики активных попыток,
  поток событий за час и журнал последних событий ИИ и решений по личности.

Эндпоинты ничего не изменяют и не пишут аудит: персональных результатов в них нет (только
агрегаты; журнал ИИ в ИИ-центре доступен администратору политик прокторинга).
"""

import asyncio
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta
from typing import Literal

from fastapi import APIRouter, Depends, Query, status
from pydantic import BaseModel
from sqlalchemy import func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app import api as system_api
from app.api import probe_minio, probe_redis
from app.authz import OVERSEE_PERMISSION, authorize_exam, manageable_exam_filter
from app.config import get_settings
from app.db import get_db
from app.dependencies import Principal, require_permission
from app.errors import api_error
from app.event_catalog import TECHNICAL_EVENT_TYPES
from app.evidence_storage import EvidenceStorage, get_evidence_storage
from app.face_engine import MANUAL_REVIEW, MATCH, MISMATCH, FaceEngine, get_face_engine
from app.models import (
    ACTIVE_SESSION_STATUSES,
    OPEN_INCIDENT_STATUSES,
    Appeal,
    AppealStatus,
    Exam,
    ExamAssignment,
    ExamSession,
    Group,
    IdentityCheck,
    IdentityCheckStatus,
    IncidentKind,
    IncidentStatus,
    ProctoringEvent,
    ProctoringIncident,
    SessionRisk,
    User,
    UserGroup,
)
from app.risk_engine import RULE_METADATA
from app.schemas import DependencyState
from app.schemas_exams import error_responses
from app.timeutils import as_utc, utc_now

router = APIRouter(tags=["analytics"])

MAX_RANGE_DAYS = 366
DEFAULT_RANGE_DAYS = 30
TOP_RISK_ROWS = 10
LOG_ROWS = 16
THROUGHPUT_BUCKET_MINUTES = 10
THROUGHPUT_BUCKETS = 6

PENDING_STATUSES = frozenset(OPEN_INCIDENT_STATUSES)
CONFIRMED_STATUSES = frozenset({IncidentStatus.CONFIRMED, IncidentStatus.APPEALED})


# --- Схемы ------------------------------------------------------------------------------------


class OverviewTotals(BaseModel):
    exams_held: int
    attempts: int
    # Попытки без технических инцидентов (потеря камеры, микрофона, сети).
    attempts_without_technical: int
    # Средний индекс доверия (100 − риск) по попыткам с оценкой риска; None — оценок нет.
    trust_average: float | None
    trust_sample: int
    ai_flags: int
    confirmed_violations: int
    ai_flags_per_100: float | None
    violations_per_100: float | None


class OverviewWeek(BaseModel):
    week_start: date
    exams_held: int
    attempts: int
    trust_average: float | None
    ai_flags: int
    confirmed_violations: int
    ai_flags_per_100: float | None
    violations_per_100: float | None


class FlagTypeRow(BaseModel):
    event_type: str
    count: int
    confirmed: int
    rejected: int


class FlagDecisions(BaseModel):
    confirmed: int
    rejected: int
    inconclusive: int
    pending: int


class TopRiskRow(BaseModel):
    exam_id: str
    exam_title: str
    group_id: str | None
    group_name: str | None
    attempts: int
    violation_attempts: int
    # Доля попыток с подтверждённым нарушением, 0–1.
    violation_rate: float
    ai_flags: int
    trust_average: float | None


class NamedItem(BaseModel):
    id: str
    name: str


class AnalyticsOverviewResponse(BaseModel):
    date_from: date
    date_to: date
    previous_from: date
    previous_to: date
    exam_id: str | None
    group_id: str | None
    generated_at: datetime
    totals: OverviewTotals
    previous: OverviewTotals
    weeks: list[OverviewWeek]
    flag_types: list[FlagTypeRow]
    decisions: FlagDecisions
    top_risks: list[TopRiskRow]
    top_risks_total: int
    groups: list[NamedItem]
    # Риск — сигнал для проверки человеком, а не решение (как в отчётах по сессиям).
    human_review_required: bool = True


class DependencyCheck(BaseModel):
    name: Literal["database", "redis", "storage", "face_engine"]
    status: Literal["ok", "error"]


class FaceEngineInfo(BaseModel):
    available: bool
    model_version: str | None
    match_threshold: float
    detection_threshold: float
    min_face_px: int
    concurrency: int


class RiskRulesInfo(BaseModel):
    version: str
    date: str
    changes: str


class SensorCounts(BaseModel):
    reported: int
    camera: int
    microphone: int
    screen: int
    visible: int
    fullscreen: int
    ai_active: int
    # Движок клиентского ИИ по heartbeat: wasm, webgpu, cpu, shape-detection …
    ai_engines: dict[str, int]


class IdentityDecisions(BaseModel):
    total: int
    match: int
    mismatch: int
    manual_review: int


class ModelUsage(BaseModel):
    model_version: str | None
    events: int


class ThroughputBucket(BaseModel):
    start: datetime
    ai: int
    browser: int
    other: int


class AiLogEntry(BaseModel):
    at: datetime
    kind: Literal["event", "identity"]
    event_type: str | None
    source: str | None
    confidence: float | None
    model_version: str | None
    decision: str | None
    session_id: str
    student_name: str | None
    exam_title: str | None


class AiStatusResponse(BaseModel):
    generated_at: datetime
    status: Literal["ok", "degraded"]
    version: str
    checks: list[DependencyCheck]
    face_engine: FaceEngineInfo
    risk_rules: RiskRulesInfo
    active_attempts: int
    sensors: SensorCounts
    events_last_hour: int
    events_last_hour_by_source: dict[str, int]
    models_last_24h: list[ModelUsage]
    identity_last_24h: IdentityDecisions
    open_incidents: int
    throughput: list[ThroughputBucket]
    log: list[AiLogEntry]


# --- Обзор ------------------------------------------------------------------------------------


def per_100(count: int, attempts: int) -> float | None:
    return round(count * 100 / attempts, 2) if attempts else None


def trust_of(score: object) -> int:
    return 100 - max(0, min(100, round(float(score) * 100)))  # type: ignore[arg-type]


def average(values: list[int]) -> float | None:
    return round(sum(values) / len(values), 1) if values else None


def decision_of(incident_status: str, appeal_status: str | None) -> str:
    """Решение по отметке: confirmed / rejected / inconclusive / pending."""
    if incident_status in CONFIRMED_STATUSES:
        return "confirmed"
    if incident_status == IncidentStatus.RESOLVED:
        # RESOLVED — итог апелляции: OVERTURNED снимает нарушение, UPHELD оставляет.
        return "rejected" if appeal_status == AppealStatus.OVERTURNED else "confirmed"
    if incident_status == IncidentStatus.REJECTED:
        return "rejected"
    if incident_status == IncidentStatus.INCONCLUSIVE:
        return "inconclusive"
    return "pending"


@dataclass
class Attempt:
    exam_id: str
    student_id: str
    local_day: date
    trust: int | None
    ai_flags: int = 0
    confirmed: int = 0
    technical: bool = False


@dataclass
class Bucket:
    exams: set[str] = field(default_factory=set)
    attempts: int = 0
    trust: list[int] = field(default_factory=list)
    ai_flags: int = 0
    confirmed: int = 0
    violation_attempts: int = 0
    technical_attempts: int = 0

    def add(self, attempt: Attempt) -> None:
        self.exams.add(attempt.exam_id)
        self.attempts += 1
        if attempt.trust is not None:
            self.trust.append(attempt.trust)
        self.ai_flags += attempt.ai_flags
        self.confirmed += attempt.confirmed
        self.violation_attempts += 1 if attempt.confirmed else 0
        self.technical_attempts += 1 if attempt.technical else 0

    def totals(self) -> OverviewTotals:
        return OverviewTotals(
            exams_held=len(self.exams),
            attempts=self.attempts,
            attempts_without_technical=self.attempts - self.technical_attempts,
            trust_average=average(self.trust),
            trust_sample=len(self.trust),
            ai_flags=self.ai_flags,
            confirmed_violations=self.confirmed,
            ai_flags_per_100=per_100(self.ai_flags, self.attempts),
            violations_per_100=per_100(self.confirmed, self.attempts),
        )


def week_start(day: date) -> date:
    return day - timedelta(days=day.weekday())


async def visible_groups(db: AsyncSession, principal: Principal) -> list[NamedItem]:
    """Группы для фильтра: надзору — все группы организации, остальным — свои группы и
    группы студентов, назначенных на экзамены, которыми пользователь управляет."""
    statement = select(Group.id, Group.name).where(
        Group.organization_id == principal.organization_id
    )
    if OVERSEE_PERMISSION not in principal.permissions:
        assigned_students = (
            select(ExamAssignment.student_id)
            .join(Exam, Exam.id == ExamAssignment.exam_id)
            .where(manageable_exam_filter(principal))
        )
        member_groups = select(UserGroup.group_id).where(UserGroup.user_id.in_(assigned_students))
        statement = statement.where(
            or_(Group.owner_id == principal.user.id, Group.id.in_(member_groups))
        )
    rows = (await db.execute(statement.order_by(Group.name, Group.id))).all()
    return [NamedItem(id=group_id, name=name) for group_id, name in rows]


@router.get(
    "/reports/overview",
    response_model=AnalyticsOverviewResponse,
    responses=error_responses(
        {
            403: ["EXAM_MANAGE_FORBIDDEN"],
            404: ["EXAM_NOT_FOUND", "GROUP_NOT_FOUND"],
            422: ["ANALYTICS_RANGE_INVALID"],
        }
    ),
)
async def reports_overview(
    date_from: date | None = Query(default=None, description="Первый день периода (включительно)"),
    date_to: date | None = Query(default=None, description="Последний день периода (включительно)"),
    exam_id: str | None = Query(default=None, max_length=36),
    group_id: str | None = Query(default=None, max_length=36),
    utc_offset_minutes: int = Query(
        default=0, ge=-720, le=840, description="Смещение часового пояса пользователя от UTC"
    ),
    principal: Principal = Depends(require_permission("reports.read")),
    db: AsyncSession = Depends(get_db),
) -> AnalyticsOverviewResponse:
    offset = timedelta(minutes=utc_offset_minutes)
    today = (utc_now() + offset).date()
    last_day = date_to or today
    first_day = date_from or last_day - timedelta(days=DEFAULT_RANGE_DAYS - 1)
    length = (last_day - first_day).days + 1
    if length < 1 or length > MAX_RANGE_DAYS:
        raise api_error(
            422,
            "ANALYTICS_RANGE_INVALID",
            f"date_from must not be after date_to; the period is at most {MAX_RANGE_DAYS} days",
        )
    previous_first = first_day - timedelta(days=length)

    def utc_start(day: date) -> datetime:
        return datetime.combine(day, time.min, tzinfo=UTC) - offset

    period_start, period_end = utc_start(first_day), utc_start(last_day + timedelta(days=1))
    previous_start = utc_start(previous_first)

    if exam_id:
        await authorize_exam(db, principal, exam_id, manage=True)
    if group_id:
        group = await db.scalar(
            select(Group.id).where(
                Group.id == group_id, Group.organization_id == principal.organization_id
            )
        )
        if group is None:
            raise api_error(status.HTTP_404_NOT_FOUND, "GROUP_NOT_FOUND", "Group not found")

    conditions = [
        ExamSession.organization_id == principal.organization_id,
        manageable_exam_filter(principal),
        ExamSession.started_at.is_not(None),
        ExamSession.started_at >= previous_start,
        ExamSession.started_at < period_end,
    ]
    if exam_id:
        conditions.append(ExamSession.exam_id == exam_id)
    if group_id:
        conditions.append(
            ExamSession.student_id.in_(
                select(UserGroup.user_id).where(UserGroup.group_id == group_id)
            )
        )
    scoped_ids = (
        select(ExamSession.id).join(Exam, Exam.id == ExamSession.exam_id).where(*conditions)
    )

    # 1. Попытки текущего и предыдущего периода (одна строка на попытку, без содержимого).
    attempts: dict[str, Attempt] = {}
    previous_bucket = Bucket()
    current_ids: list[str] = []
    for session_id, session_exam, student_id, started_at, score in (
        await db.execute(
            select(
                ExamSession.id,
                ExamSession.exam_id,
                ExamSession.student_id,
                ExamSession.started_at,
                SessionRisk.score,
            )
            .join(Exam, Exam.id == ExamSession.exam_id)
            .outerjoin(SessionRisk, SessionRisk.session_id == ExamSession.id)
            .where(*conditions)
        )
    ).all():
        started = as_utc(started_at)
        attempts[session_id] = Attempt(
            exam_id=session_exam,
            student_id=student_id,
            local_day=(started + offset).date(),
            trust=trust_of(score) if score is not None else None,
        )
        if started >= period_start:
            current_ids.append(session_id)

    # 2. Инциденты этих попыток, сгруппированные в SQL.
    flag_types: dict[str, Counter[str]] = defaultdict(Counter)
    decisions: Counter[str] = Counter()
    for session_id, kind, incident_status, appeal_status, event_type, count in (
        await db.execute(
            select(
                ProctoringIncident.session_id,
                ProctoringIncident.kind,
                ProctoringIncident.status,
                Appeal.status,
                ProctoringIncident.primary_event_type,
                func.count(ProctoringIncident.id),
            )
            .outerjoin(Appeal, Appeal.incident_id == ProctoringIncident.id)
            .where(
                ProctoringIncident.organization_id == principal.organization_id,
                ProctoringIncident.session_id.in_(scoped_ids),
            )
            .group_by(
                ProctoringIncident.session_id,
                ProctoringIncident.kind,
                ProctoringIncident.status,
                Appeal.status,
                ProctoringIncident.primary_event_type,
            )
        )
    ).all():
        attempt = attempts.get(session_id)
        if attempt is None:
            continue
        count = int(count)
        technical = kind == IncidentKind.TECHNICAL or event_type in TECHNICAL_EVENT_TYPES
        if technical:
            attempt.technical = True
            continue
        decision = decision_of(incident_status, appeal_status)
        if decision == "confirmed":
            attempt.confirmed += count
        if kind == IncidentKind.AUTO:
            attempt.ai_flags += count
            if attempt.local_day >= first_day:
                flag_types[event_type or "UNKNOWN"][decision] += count
                flag_types[event_type or "UNKNOWN"]["total"] += count
                decisions[decision] += count

    # 3. Группы студентов (для строк «экзамен × группа»).
    current = [attempts[session_id] for session_id in current_ids]
    students = {attempt.student_id for attempt in current}
    memberships: dict[str, list[tuple[str, str]]] = defaultdict(list)
    if students:
        membership_rows = await db.execute(
            select(UserGroup.user_id, Group.id, Group.name)
            .join(Group, Group.id == UserGroup.group_id)
            .where(
                Group.organization_id == principal.organization_id,
                UserGroup.user_id.in_(students),
                *([Group.id == group_id] if group_id else []),
            )
            .order_by(Group.name)
        )
        for user_id, member_group, name in membership_rows.all():
            memberships[user_id].append((member_group, name))
    titles = dict(
        (
            await db.execute(
                select(Exam.id, Exam.title).where(
                    Exam.id.in_({attempt.exam_id for attempt in current})
                )
            )
        ).all()
    )

    total_bucket = Bucket()
    weeks: dict[date, Bucket] = {}
    cursor = week_start(first_day)
    while cursor <= last_day:
        weeks[cursor] = Bucket()
        cursor += timedelta(days=7)
    cells: dict[tuple[str, str | None], Bucket] = defaultdict(Bucket)
    group_names: dict[str, str] = {}
    for attempt in attempts.values():
        if attempt.local_day < first_day:
            previous_bucket.add(attempt)
            continue
        total_bucket.add(attempt)
        weeks[week_start(attempt.local_day)].add(attempt)
        for member_group, name in memberships.get(attempt.student_id) or [(None, None)]:
            if member_group is not None:
                group_names[member_group] = name
            cells[(attempt.exam_id, member_group)].add(attempt)

    ranked = sorted(
        cells.items(),
        key=lambda item: (
            -(item[1].violation_attempts / item[1].attempts),
            average(item[1].trust) if item[1].trust else 101,
            -item[1].ai_flags / item[1].attempts,
            -item[1].attempts,
            titles.get(item[0][0], ""),
        ),
    )
    top_risks = [
        TopRiskRow(
            exam_id=cell_exam,
            exam_title=titles.get(cell_exam, ""),
            group_id=cell_group,
            group_name=group_names.get(cell_group) if cell_group else None,
            attempts=bucket.attempts,
            violation_attempts=bucket.violation_attempts,
            violation_rate=round(bucket.violation_attempts / bucket.attempts, 4),
            ai_flags=bucket.ai_flags,
            trust_average=average(bucket.trust),
        )
        for (cell_exam, cell_group), bucket in ranked[:TOP_RISK_ROWS]
    ]
    week_rows = []
    for start, bucket in weeks.items():
        totals = bucket.totals()
        week_rows.append(
            OverviewWeek(
                week_start=start,
                exams_held=totals.exams_held,
                attempts=totals.attempts,
                trust_average=totals.trust_average,
                ai_flags=totals.ai_flags,
                confirmed_violations=totals.confirmed_violations,
                ai_flags_per_100=totals.ai_flags_per_100,
                violations_per_100=totals.violations_per_100,
            )
        )
    return AnalyticsOverviewResponse(
        date_from=first_day,
        date_to=last_day,
        previous_from=previous_first,
        previous_to=first_day - timedelta(days=1),
        exam_id=exam_id,
        group_id=group_id,
        generated_at=utc_now(),
        totals=total_bucket.totals(),
        previous=previous_bucket.totals(),
        weeks=week_rows,
        flag_types=sorted(
            (
                FlagTypeRow(
                    event_type=event_type,
                    count=counts["total"],
                    confirmed=counts["confirmed"],
                    rejected=counts["rejected"],
                )
                for event_type, counts in flag_types.items()
            ),
            key=lambda row: (-row.count, row.event_type),
        ),
        decisions=FlagDecisions(
            confirmed=decisions["confirmed"],
            rejected=decisions["rejected"],
            inconclusive=decisions["inconclusive"],
            pending=decisions["pending"],
        ),
        top_risks=top_risks,
        top_risks_total=len(cells),
        groups=await visible_groups(db, principal),
    )


# --- ИИ-центр ---------------------------------------------------------------------------------


async def probe_storage(storage: EvidenceStorage) -> DependencyState:
    """Проба хранилища /ready, но без ложного «error», когда параллельная проба (/ready
    оболочки или второй запрос этой страницы) ещё идёт: дожидаемся её, не дольше таймаута."""
    waited = 0.0
    while system_api._probe_running.locked() and waited < system_api.PROBE_TIMEOUT_SECONDS:
        await asyncio.sleep(0.05)
        waited += 0.05
    return await probe_minio(storage)


def source_bucket(source: str) -> Literal["ai", "browser", "other"]:
    if source == "client_ai":
        return "ai"
    if source == "browser":
        return "browser"
    return "other"


@router.get("/admin/ai/status", response_model=AiStatusResponse)
async def ai_status(
    principal: Principal = Depends(require_permission("policies.manage")),
    db: AsyncSession = Depends(get_db),
    storage: EvidenceStorage = Depends(get_evidence_storage),
    engine: FaceEngine | None = Depends(get_face_engine),
) -> AiStatusResponse:
    settings = get_settings()
    organization_id = principal.organization_id
    now = utc_now()
    hour_ago = now - timedelta(hours=1)
    day_ago = now - timedelta(days=1)

    # База отвечает (этот запрос), Redis и хранилище — те же пробы, что у /ready.
    database_ok = True
    try:
        await db.execute(text("SELECT 1"))
    except Exception:  # noqa: BLE001 - состояние, а не ошибка запроса
        database_ok = False
    redis_state, storage_state = await asyncio.gather(probe_redis(), probe_storage(storage))
    checks = [
        DependencyCheck(name="database", status="ok" if database_ok else "error"),
        DependencyCheck(name="redis", status="ok" if redis_state.status == "ok" else "error"),
        DependencyCheck(name="storage", status="ok" if storage_state.status == "ok" else "error"),
        DependencyCheck(name="face_engine", status="ok" if engine is not None else "error"),
    ]

    active_sensors = list(
        await db.scalars(
            select(ExamSession.sensor_status_json).where(
                ExamSession.organization_id == organization_id,
                ExamSession.status.in_(ACTIVE_SESSION_STATUSES),
            )
        )
    )
    engines: Counter[str] = Counter()
    sensor_counts: Counter[str] = Counter()
    for sensors in active_sensors:
        if not isinstance(sensors, dict):
            continue
        sensor_counts["reported"] += 1
        for name in ("camera", "microphone", "screen"):
            if sensors.get(name) == "active":
                sensor_counts[name] += 1
        for name in ("visible", "fullscreen"):
            if sensors.get(name) is True:
                sensor_counts[name] += 1
        if sensors.get("ai") == "active":
            sensor_counts["ai_active"] += 1
        engine_name = sensors.get("ai_engine")
        if isinstance(engine_name, str) and engine_name:
            engines[engine_name[:40]] += 1

    by_source = {
        str(source): int(count)
        for source, count in (
            await db.execute(
                select(ProctoringEvent.source, func.count(ProctoringEvent.id))
                .where(
                    ProctoringEvent.organization_id == organization_id,
                    ProctoringEvent.created_at >= hour_ago,
                )
                .group_by(ProctoringEvent.source)
            )
        ).all()
    }
    models = [
        ModelUsage(model_version=version, events=int(count))
        for version, count in (
            await db.execute(
                select(ProctoringEvent.model_version, func.count(ProctoringEvent.id))
                .where(
                    ProctoringEvent.organization_id == organization_id,
                    ProctoringEvent.source == "client_ai",
                    ProctoringEvent.created_at >= day_ago,
                )
                .group_by(ProctoringEvent.model_version)
                .order_by(func.count(ProctoringEvent.id).desc())
            )
        ).all()
    ]

    # Поток за 60 минут по 10-минутным интервалам (границы — от текущей минуты назад).
    window_end = now.replace(second=0, microsecond=0) + timedelta(minutes=1)
    window_start = window_end - timedelta(minutes=THROUGHPUT_BUCKET_MINUTES * THROUGHPUT_BUCKETS)
    buckets = [
        ThroughputBucket(
            start=window_start + timedelta(minutes=THROUGHPUT_BUCKET_MINUTES * index),
            ai=0,
            browser=0,
            other=0,
        )
        for index in range(THROUGHPUT_BUCKETS)
    ]
    for created_at, source in (
        await db.execute(
            select(ProctoringEvent.created_at, ProctoringEvent.source).where(
                ProctoringEvent.organization_id == organization_id,
                ProctoringEvent.created_at >= window_start,
            )
        )
    ).all():
        index = int((as_utc(created_at) - window_start).total_seconds() // 60) // (
            THROUGHPUT_BUCKET_MINUTES
        )
        if 0 <= index < THROUGHPUT_BUCKETS:
            bucket = buckets[index]
            name = source_bucket(str(source))
            setattr(bucket, name, getattr(bucket, name) + 1)

    identity_rows = list(
        (
            await db.execute(
                select(IdentityCheck.details_json).where(
                    IdentityCheck.organization_id == organization_id,
                    IdentityCheck.created_at >= day_ago,
                    IdentityCheck.status != IdentityCheckStatus.PENDING,
                )
            )
        ).scalars()
    )
    identity: Counter[str] = Counter()
    for details in identity_rows:
        match = (details or {}).get("face_match") if isinstance(details, dict) else None
        decision = match.get("decision") if isinstance(match, dict) else None
        identity[decision if decision in (MATCH, MISMATCH) else MANUAL_REVIEW] += 1

    open_incidents = int(
        await db.scalar(
            select(func.count(ProctoringIncident.id)).where(
                ProctoringIncident.organization_id == organization_id,
                ProctoringIncident.status.in_(OPEN_INCIDENT_STATUSES),
                ProctoringIncident.kind != IncidentKind.TECHNICAL,
            )
        )
        or 0
    )

    # Журнал: последние клиентские события и решения по личности, с именем студента.
    log: list[AiLogEntry] = []
    event_rows = (
        await db.execute(
            select(
                ProctoringEvent.created_at,
                ProctoringEvent.event_type,
                ProctoringEvent.source,
                ProctoringEvent.confidence,
                ProctoringEvent.model_version,
                ExamSession.id,
                User.full_name,
                Exam.title,
            )
            .join(ExamSession, ExamSession.id == ProctoringEvent.session_id)
            .join(User, User.id == ExamSession.student_id)
            .join(Exam, Exam.id == ExamSession.exam_id)
            .where(
                ProctoringEvent.organization_id == organization_id,
                ProctoringEvent.source.in_(("client_ai", "browser")),
            )
            .order_by(ProctoringEvent.created_at.desc(), ProctoringEvent.id.desc())
            .limit(LOG_ROWS)
        )
    ).all()
    for created_at, event_type, source, confidence, version, session_id, name, title in event_rows:
        log.append(
            AiLogEntry(
                at=as_utc(created_at),
                kind="event",
                event_type=event_type,
                source=source,
                confidence=float(confidence) if confidence is not None else None,
                model_version=version,
                decision=None,
                session_id=session_id,
                student_name=name,
                exam_title=title,
            )
        )
    check_rows = (
        await db.execute(
            select(
                IdentityCheck.created_at,
                IdentityCheck.details_json,
                ExamSession.id,
                User.full_name,
                Exam.title,
            )
            .join(ExamSession, ExamSession.id == IdentityCheck.session_id)
            .join(User, User.id == ExamSession.student_id)
            .join(Exam, Exam.id == ExamSession.exam_id)
            .where(
                IdentityCheck.organization_id == organization_id,
                IdentityCheck.status != IdentityCheckStatus.PENDING,
            )
            .order_by(IdentityCheck.created_at.desc(), IdentityCheck.id.desc())
            .limit(LOG_ROWS)
        )
    ).all()
    for created_at, details, session_id, name, title in check_rows:
        match = (details or {}).get("face_match") if isinstance(details, dict) else None
        match = match if isinstance(match, dict) else {}
        decision = match.get("decision")
        similarity = match.get("similarity")
        log.append(
            AiLogEntry(
                at=as_utc(created_at),
                kind="identity",
                event_type=None,
                source="server",
                confidence=float(similarity) if isinstance(similarity, int | float) else None,
                model_version=match.get("model_version")
                if isinstance(match.get("model_version"), str)
                else None,
                decision=decision if decision in (MATCH, MISMATCH, MANUAL_REVIEW) else None,
                session_id=session_id,
                student_name=name,
                exam_title=title,
            )
        )
    log.sort(key=lambda entry: entry.at, reverse=True)

    healthy = all(check.status == "ok" for check in checks)
    return AiStatusResponse(
        generated_at=now,
        status="ok" if healthy else "degraded",
        version=settings.app_version,
        checks=checks,
        face_engine=FaceEngineInfo(
            available=engine is not None,
            model_version=engine.model_version if engine is not None else None,
            match_threshold=settings.face_match_threshold,
            detection_threshold=settings.face_detection_score_threshold,
            min_face_px=settings.face_min_size_px,
            concurrency=settings.face_analysis_concurrency,
        ),
        risk_rules=RiskRulesInfo(
            version=RULE_METADATA["version"],
            date=RULE_METADATA["date"],
            changes=RULE_METADATA["changes"],
        ),
        active_attempts=len(active_sensors),
        sensors=SensorCounts(
            reported=sensor_counts["reported"],
            camera=sensor_counts["camera"],
            microphone=sensor_counts["microphone"],
            screen=sensor_counts["screen"],
            visible=sensor_counts["visible"],
            fullscreen=sensor_counts["fullscreen"],
            ai_active=sensor_counts["ai_active"],
            ai_engines=dict(engines.most_common()),
        ),
        events_last_hour=sum(by_source.values()),
        events_last_hour_by_source=by_source,
        models_last_24h=models,
        identity_last_24h=IdentityDecisions(
            total=sum(identity.values()),
            match=identity[MATCH],
            mismatch=identity[MISMATCH],
            manual_review=identity[MANUAL_REVIEW],
        ),
        open_incidents=open_incidents,
        throughput=buckets,
        log=log[:LOG_ROWS],
    )
