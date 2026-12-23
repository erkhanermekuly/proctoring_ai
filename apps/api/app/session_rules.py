"""Правила жизненного цикла сессии, общие для API и фонового worker'а."""

import hashlib
import hmac
import logging
from datetime import datetime, timedelta
from typing import Any, Literal, NamedTuple

from fastapi import status
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit import add_audit_log
from app.config import get_settings
from app.errors import api_error
from app.event_catalog import AI_EVENT_DETECTORS
from app.models import (
    ACTIVE_SESSION_STATUSES,
    Exam,
    ExamAssignment,
    ExamSession,
    GradingStatus,
    ProctoringPolicy,
    ResultsVisibility,
    RiskProfile,
    SessionStatus,
)
from app.risk_engine import RULE_VERSION, WEIGHTS
from app.schemas import LifecycleResponse
from app.timeutils import as_utc, utc_now

logger = logging.getLogger(__name__)

HEARTBEAT_OFFLINE_AFTER_SECONDS = 45
# Детекторы клиентского AI; режим MANUAL и приспособления отключают только их — события
# браузера (вкладка, фокус, экран) остаются.
AI_DETECTORS = ("face", "objects", "audio", "head_pose")
PROCTORING_MODES = ("MANUAL", "HYBRID", "FULL_AI", "RECORDED_REVIEW")
RISK_PROFILES = ("LOW", "BALANCED", "STRICT", "CUSTOM")
FINISHED_SESSION_STATUSES = frozenset({SessionStatus.COMPLETED, SessionStatus.TERMINATED})
MAX_EXTRA_TIME_MINUTES = 600


def normalize_risk_weights(value: dict[str, float]) -> dict[str, float]:
    """Веса сигналов профиля CUSTOM: только сигналы ``risk_engine.WEIGHTS``, значения 0–1."""
    unknown = sorted(set(value) - set(WEIGHTS))
    if unknown:
        raise ValueError(f"unknown risk signals: {', '.join(unknown)}")
    for signal, weight in value.items():
        if not 0 <= weight <= 1:
            raise ValueError(f"weight of {signal} must be between 0 and 1")
    return {signal: round(float(value[signal]), 4) for signal in sorted(value)}


def validation_fields(exc: ValidationError) -> list[dict[str, str]]:
    """Ошибки pydantic как ``fields`` ответа 422 (поле через точку, тип, сообщение)."""
    return [
        {
            "field": ".".join(str(part) for part in error["loc"]),
            "type": error["type"],
            "message": error["msg"],
        }
        for error in exc.errors()
    ]


class DetectorSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")

    face: bool = True
    objects: bool = True
    audio: bool = True
    head_pose: bool = True
    browser: bool = True


class PolicySettings(BaseModel):
    """Схема ``proctoring_policies.settings_json`` (docs/api/contracts.md, «Политика»)."""

    model_config = ConfigDict(extra="forbid")

    disable_ai: bool = False
    detectors: DetectorSettings = Field(default_factory=DetectorSettings)
    require_fullscreen: bool = True
    allow_copy_paste: bool = False
    # Долгий офлайн (ТЗ §23): продолжить (время идёт), приостановить (время попытки не идёт,
    # пока нет связи) или завершить через offline_terminate_minutes.
    offline_action: Literal["CONTINUE", "PAUSE", "TERMINATE"] = "CONTINUE"
    offline_terminate_minutes: int = Field(default=15, ge=1, le=240)
    # Срок хранения записей = окно подачи апелляции (app/evidence_retention.py).
    retention_days: int = Field(default=14, ge=1, le=3650)
    # Профиль риска CUSTOM: собственные веса академических сигналов (0–1) вместо весов по
    # умолчанию (risk_engine.WEIGHTS, GET /policies/risk-defaults); не указанные сигналы
    # сохраняют вес по умолчанию. Остальные профили это поле не используют.
    risk_weights: dict[str, float] = Field(default_factory=dict)

    @field_validator("risk_weights")
    @classmethod
    def _known_risk_signals(cls, value: dict[str, float]) -> dict[str, float]:
        return normalize_risk_weights(value)


# Поля политики, которые экзамен задаёт сам; срок хранения записей остаётся за политикой.
EXAM_RULE_FIELDS = (
    "disable_ai",
    "detectors",
    "require_fullscreen",
    "allow_copy_paste",
    "offline_action",
    "offline_terminate_minutes",
    "risk_weights",
)


class ExamProctoringRules(BaseModel):
    """Схема ``exams.proctoring_json`` — правила прокторинга самого экзамена.

    Шаг «Правила прокторинга» мастера экзамена: те же поля, что у версии политики (кроме срока
    хранения записей — он общий для организации), плюс режим и профиль риска. ``NULL`` в
    экзамене — действует политика (версия экзамена или активная версия организации).
    """

    model_config = ConfigDict(extra="forbid")

    mode: Literal["MANUAL", "HYBRID", "FULL_AI", "RECORDED_REVIEW"] = "HYBRID"
    risk_profile: Literal["LOW", "BALANCED", "STRICT", "CUSTOM"] = "BALANCED"
    disable_ai: bool = False
    detectors: DetectorSettings = Field(default_factory=DetectorSettings)
    require_fullscreen: bool = True
    allow_copy_paste: bool = False
    offline_action: Literal["CONTINUE", "PAUSE", "TERMINATE"] = "CONTINUE"
    offline_terminate_minutes: int = Field(default=15, ge=1, le=240)
    risk_weights: dict[str, float] = Field(default_factory=dict)

    @field_validator("risk_weights")
    @classmethod
    def _known_risk_signals(cls, value: dict[str, float]) -> dict[str, float]:
        return normalize_risk_weights(value)

    @model_validator(mode="after")
    def _weights_only_for_custom(self) -> "ExamProctoringRules":
        # Веса действуют только в профиле CUSTOM — в остальных не сохраняются.
        if self.risk_profile != "CUSTOM":
            self.risk_weights = {}
        return self


class EffectiveProctoring(NamedTuple):
    """Итоговые правила попытки до учёта приспособлений назначения."""

    mode: str
    risk_profile: str
    settings: PolicySettings
    # EXAM — правила экзамена, POLICY — версия политики, DEFAULT — политики нет.
    source: Literal["EXAM", "POLICY", "DEFAULT"]


class Accommodations(BaseModel):
    """Схема ``exam_assignments.accommodations_json``."""

    model_config = ConfigDict(extra="forbid")

    disabled_detectors: list[Literal["face", "objects", "audio", "head_pose"]] = Field(
        default_factory=list, max_length=4
    )
    note: str | None = Field(default=None, max_length=1000)


def parse_policy_settings(raw: dict[str, Any] | None) -> PolicySettings:
    """Настройки сохранённой политики. Некорректные значения не должны ронять создание
    сессии у всей организации: берутся значения по умолчанию, ошибка — в журнал."""
    try:
        return PolicySettings.model_validate(raw or {})
    except ValidationError:
        logger.warning("invalid proctoring policy settings; defaults are used")
        return PolicySettings()


def parse_exam_rules(raw: dict[str, Any] | None) -> ExamProctoringRules | None:
    """Правила самого экзамена; ``None`` — экзамен следует политике. Некорректное значение в
    базе не должно ронять создание сессии: оно пропускается с записью в журнал."""
    if not raw:
        return None
    try:
        return ExamProctoringRules.model_validate(raw)
    except ValidationError:
        logger.warning("invalid exam proctoring rules; the policy is used")
        return None


def effective_proctoring(exam: Exam, policy: ProctoringPolicy | None) -> EffectiveProctoring:
    """Правила экзамена поверх политики: экзамен задаёт режим, профиль риска, детекторы,
    браузер и потерю связи, политика — срок хранения записей (и всё остальное, пока у
    экзамена своих правил нет)."""
    settings = parse_policy_settings(policy.settings_json if policy else None)
    rules = parse_exam_rules(getattr(exam, "proctoring_json", None))
    if rules is not None:
        own = {name: getattr(rules, name) for name in EXAM_RULE_FIELDS}
        return EffectiveProctoring(
            rules.mode, rules.risk_profile, settings.model_copy(update=own), "EXAM"
        )
    mode = policy.mode if policy and policy.mode in PROCTORING_MODES else "HYBRID"
    risk_profile = (
        policy.risk_profile if policy and policy.risk_profile in RISK_PROFILES else "BALANCED"
    )
    return EffectiveProctoring(mode, risk_profile, settings, "POLICY" if policy else "DEFAULT")


def parse_accommodations(raw: dict[str, Any] | None) -> Accommodations:
    try:
        return Accommodations.model_validate(raw or {})
    except ValidationError:
        logger.warning("invalid assignment accommodations; ignored")
        return Accommodations()


def deadline_with_grace(session: ExamSession) -> datetime | None:
    if session.server_deadline is None:
        return None
    return session.server_deadline + timedelta(seconds=get_settings().submission_grace_seconds)


def deadline_passed(session: ExamSession, now: datetime | None = None) -> bool:
    limit = deadline_with_grace(session)
    return limit is not None and (now or utc_now()) > limit


OFFLINE_ACTIONS = ("CONTINUE", "PAUSE", "TERMINATE")


def snapshot_offline_action(session: ExamSession) -> str:
    value = (session.policy_snapshot or {}).get("offline_action")
    return value if value in OFFLINE_ACTIONS else "CONTINUE"


def time_paused(session: ExamSession) -> bool:
    """Политика PAUSE: пока попытка офлайн (TEMP_OFFLINE), её время не идёт (ТЗ §23)."""
    return session.status == SessionStatus.TEMP_OFFLINE and snapshot_offline_action(session) == (
        "PAUSE"
    )


async def resume_after_offline(
    db: AsyncSession, session: ExamSession, now: datetime | None = None
) -> int | None:
    """TEMP_OFFLINE → IN_PROGRESS по первому запросу клиента после восстановления связи.

    Вызывается под блокировкой строки сессии до проверки дедлайна и до обновления
    ``last_heartbeat_at``. При политике PAUSE дедлайн сдвигается на время без связи (от
    последнего сигнала клиента), но не дальше конца окна экзамена с дополнительным временем.
    Возвращает число секунд продления (0 — без продления) или ``None``, если сессия не была
    офлайн.
    """
    if session.status != SessionStatus.TEMP_OFFLINE:
        return None
    now = now or utc_now()
    extended = 0
    offline_seconds = (
        max(0, int((now - as_utc(session.last_heartbeat_at)).total_seconds()))
        if session.last_heartbeat_at
        else 0
    )
    if time_paused(session) and session.server_deadline is not None and offline_seconds:
        deadline = as_utc(session.server_deadline)
        ends_at = await db.scalar(select(Exam.ends_at).where(Exam.id == session.exam_id))
        target = deadline + timedelta(seconds=offline_seconds)
        if ends_at is not None:
            cap = snapshot_window_end(session, ends_at) + timedelta(
                minutes=snapshot_extra_minutes(session)
            )
            target = min(target, max(cap, deadline))
        extended = max(0, int((target - deadline).total_seconds()))
        session.server_deadline = target
    session.status = SessionStatus.IN_PROGRESS
    add_audit_log(
        db,
        request=None,
        action="session.resumed",
        object_type="exam_session",
        organization_id=session.organization_id,
        actor_id=session.student_id,
        object_id=session.id,
        new_values={
            "offline_seconds": offline_seconds,
            "deadline_extended_seconds": extended,
            "server_deadline": session.server_deadline.isoformat().replace("+00:00", "Z")
            if session.server_deadline
            else None,
        },
    )
    return extended


def ensure_session_accepts_writes(session: ExamSession, detail: str) -> None:
    """Ответы, события и evidence принимаются только активной сессией до дедлайна (+grace).

    409 ``SESSION_NOT_WRITABLE`` (``detail`` — англ. текст ошибки) или
    409 ``SESSION_DEADLINE_PASSED``.
    """
    if session.status not in ACTIVE_SESSION_STATUSES:
        raise api_error(
            status.HTTP_409_CONFLICT,
            "SESSION_NOT_WRITABLE",
            detail,
            session_status=str(session.status),
        )
    # PAUSE: время офлайн-попытки заморожено; дедлайн продлевается при возобновлении.
    if deadline_passed(session) and not time_paused(session):
        raise api_error(
            status.HTTP_409_CONFLICT,
            "SESSION_DEADLINE_PASSED",
            "Session deadline has passed",
            server_deadline=session.server_deadline.isoformat()
            if session.server_deadline
            else None,
        )


def clamp_extra_minutes(value: Any) -> int:
    """Дополнительное время приспособления: целое 0…600 минут, иначе 0."""
    if isinstance(value, bool) or not isinstance(value, int):
        return 0
    return max(0, min(MAX_EXTRA_TIME_MINUTES, value))


def build_policy_snapshot(
    exam: Exam, policy: ProctoringPolicy | None, assignment: ExamAssignment | None = None
) -> dict[str, Any]:
    """Версии политики, правил и приспособлений фиксируются при создании сессии (ТЗ §22)."""
    effective = effective_proctoring(exam, policy)
    settings, mode, risk_profile = effective.settings, effective.mode, effective.risk_profile
    detectors = settings.detectors.model_dump()
    if mode == "MANUAL" or settings.disable_ai:
        for name in AI_DETECTORS:
            detectors[name] = False
    accommodations = parse_accommodations(assignment.accommodations_json if assignment else None)
    for name in accommodations.disabled_detectors:
        detectors[name] = False
    return {
        "consent_version": exam.consent_version,
        "requires_camera": exam.requires_camera,
        "requires_microphone": exam.requires_microphone,
        "requires_screen_share": exam.requires_screen_share,
        "requires_identity_check": exam.requires_identity_check,
        "policy_id": policy.id if policy else None,
        "policy_name": policy.name if policy else None,
        "policy_version": policy.version if policy else None,
        # Откуда взяты режим, профиль и детекторы: правила экзамена, политика или умолчания.
        "rules_source": effective.source,
        "mode": mode,
        "risk_profile": risk_profile,
        "risk_rule_version": RULE_VERSION,
        "detectors": detectors,
        "require_fullscreen": settings.require_fullscreen,
        "allow_copy_paste": settings.allow_copy_paste,
        "offline_action": settings.offline_action,
        "offline_terminate_minutes": settings.offline_terminate_minutes,
        "retention_days": settings.retention_days,
        "extra_time_minutes": clamp_extra_minutes(assignment.extra_time_minutes)
        if assignment
        else 0,
        "results_visibility": exam.results_visibility or ResultsVisibility.AFTER_GRADING,
        # Балл — после решения проктора по эпизодам (app.score_release). У попыток, созданных
        # до этого правила, ключа нет: уже показанный студенту балл не пропадает.
        "score_after_review": True,
        # Личный срок повторного доступа (если позже окна экзамена).
        "window_ends_at": window_end(exam, assignment).isoformat()
        if assignment is not None and assignment.access_until is not None
        else None,
        "settings": settings.model_dump(),
        # Полная запись попытки (настройка сервера на момент создания сессии; по умолчанию
        # выключена — пишутся только клипы инцидентов). Выключение позже действует и на эту
        # попытку: см. proctoring_block и recording_api.
        "full_recording": get_settings().session_recording_enabled,
    }


def disabled_monitoring_events(session: ExamSession) -> frozenset[str]:
    controls = (session.policy_snapshot or {}).get("monitoring") or {}
    return frozenset(key for key, on in controls.get("events", {}).items() if on is False)


def disabled_ai_event_types(session: ExamSession) -> frozenset[str]:
    """AI signals forbidden by the frozen policy, including legacy MANUAL snapshots."""
    snapshot = session.policy_snapshot or {}
    settings = snapshot.get("settings")
    if snapshot.get("mode") == "MANUAL" or (
        isinstance(settings, dict) and settings.get("disable_ai") is True
    ):
        return frozenset(AI_EVENT_DETECTORS)
    detectors = snapshot.get("detectors")
    if not isinstance(detectors, dict):
        return frozenset()
    return frozenset(
        event_type
        for event_type, detector in AI_EVENT_DETECTORS.items()
        if detectors.get(detector) is False
    )


def snapshot_risk_profile(session: ExamSession) -> str:
    profile = (session.policy_snapshot or {}).get("risk_profile")
    return profile if profile in {item.value for item in RiskProfile} else RiskProfile.BALANCED


def snapshot_risk_weights(session: ExamSession) -> dict[str, float] | None:
    """Веса сигналов профиля CUSTOM из снимка политики сессии; ``None`` — веса по умолчанию."""
    if snapshot_risk_profile(session) != RiskProfile.CUSTOM:
        return None
    settings = (session.policy_snapshot or {}).get("settings")
    raw = settings.get("risk_weights") if isinstance(settings, dict) else None
    if not isinstance(raw, dict):
        return None
    weights = {
        signal: float(weight)
        for signal, weight in raw.items()
        if signal in WEIGHTS
        and isinstance(weight, int | float)
        and not isinstance(weight, bool)
        and 0 <= weight <= 1
    }
    return weights or None


def snapshot_retention_days(session: ExamSession) -> int:
    value = (session.policy_snapshot or {}).get("retention_days")
    return (
        value
        if isinstance(value, int) and 1 <= value <= 3650
        else (get_settings().evidence_retention_days)
    )


def attempt_limit(exam: Exam, assignment: ExamAssignment | None) -> int:
    """Попыток доступно студенту: лимит экзамена плюс выданные преподавателем повторные."""
    extra = int(assignment.extra_attempts or 0) if assignment else 0
    return exam.max_attempts + max(0, extra)


def window_end(exam: Exam, assignment: ExamAssignment | None) -> datetime:
    """Конец окна для студента: окно экзамена или личный срок повторного доступа, что позже."""
    end = as_utc(exam.ends_at)
    if assignment is not None and assignment.access_until is not None:
        end = max(end, as_utc(assignment.access_until))
    return end


def snapshot_window_end(session: ExamSession, exam_ends_at: datetime) -> datetime:
    """Конец окна попытки: личный срок из снимка (фиксируется при создании) или окно экзамена."""
    raw = (session.policy_snapshot or {}).get("window_ends_at")
    end = as_utc(exam_ends_at)
    if isinstance(raw, str):
        try:
            end = max(end, as_utc(datetime.fromisoformat(raw.replace("Z", "+00:00"))))
        except ValueError:
            logger.warning("invalid window_ends_at in snapshot of session %s", session.id)
    return end


def snapshot_extra_minutes(session: ExamSession) -> int:
    """Дополнительное время из снимка политики (фиксируется при создании сессии)."""
    return clamp_extra_minutes((session.policy_snapshot or {}).get("extra_time_minutes"))


def session_deadline(
    exam: Exam, started_at: datetime, extra_minutes: int, ends_at: datetime | None = None
) -> datetime:
    """Дедлайн при старте: ``min(now + duration + extra, конец окна + extra)``."""
    extra = timedelta(minutes=clamp_extra_minutes(extra_minutes))
    return min(
        started_at + timedelta(minutes=exam.duration_minutes) + extra,
        as_utc(ends_at if ends_at is not None else exam.ends_at) + extra,
    )


def proctoring_block(session: ExamSession) -> dict[str, Any]:
    """Настройки клиентского прокторинга для студента (GET /sessions/{id})."""
    snapshot = session.policy_snapshot or {}
    detectors = DetectorSettings().model_dump()
    raw = snapshot.get("detectors")
    if isinstance(raw, dict):
        detectors.update({key: bool(raw[key]) for key in detectors if key in raw})
    return {
        "processing_profile": session.processing_profile or "SERVER_ASSISTED",
        "policy_version": session.policy_version,
        "config_hash": session.config_hash,
        "monitoring": snapshot.get("monitoring"),
        "mode": snapshot.get("mode", "HYBRID"),
        "detectors": detectors,
        "require_fullscreen": bool(snapshot.get("require_fullscreen", True)),
        "allow_copy_paste": bool(snapshot.get("allow_copy_paste", False)),
        "offline_action": snapshot_offline_action(session),
        # Для TERMINATE студент видит срок до завершения (worker берёт то же значение, по
        # умолчанию 15 минут).
        "offline_terminate_minutes": int(snapshot.get("offline_terminate_minutes") or 15)
        if snapshot_offline_action(session) == "TERMINATE"
        else None,
        "evidence_retention_days": snapshot_retention_days(session),
        "identity_retention_days": get_settings().identity_check_retention_days,
        # Снимок и текущая настройка сервера: выключенная на сервере полная запись
        # останавливается и у попыток, созданных, пока она была включена.
        "full_recording": bool(snapshot.get("full_recording", False))
        and get_settings().session_recording_enabled,
        "recording_video_bps": get_settings().session_recording_video_bps,
    }


def results_visibility(session: ExamSession) -> str:
    value = (session.policy_snapshot or {}).get("results_visibility")
    return (
        value
        if value in {item.value for item in ResultsVisibility}
        else (ResultsVisibility.AFTER_GRADING)
    )


def results_visible_to_student(session: ExamSession, *, awaiting_review: bool) -> bool:
    """Показывать ли студенту балл (фильтрация на сервере во всех ответах студенту).

    ``awaiting_review`` — по попытке есть эпизоды прокторинга без решения
    (``score_release.awaiting_review``)."""
    visibility = results_visibility(session)
    if visibility == ResultsVisibility.HIDDEN:
        return False
    if session.status not in FINISHED_SESSION_STATUSES or awaiting_review:
        return False
    if visibility == ResultsVisibility.IMMEDIATE:
        return True
    return session.grading_status == GradingStatus.GRADED


def student_scores(
    session: ExamSession, *, awaiting_review: bool
) -> tuple[float | None, float | None]:
    """(score_earned, score_possible) для ответа студенту: ``None``, пока балл скрыт."""
    if not results_visible_to_student(session, awaiting_review=awaiting_review):
        return None, None

    def as_float(value: Any) -> float | None:
        return None if value is None else float(value)

    return as_float(session.score_earned), as_float(session.score_possible)


def shuffle_digest(*parts: str) -> bytes:
    """Детерминированный ключ порядка (HMAC-SHA256): порядок вопросов, вариантов, целей
    и случайная выборка зависят только от сессии и не угадываются без SHUFFLE_KEY."""
    settings = get_settings()
    secret = (settings.shuffle_key or settings.jwt_secret).encode()
    return hmac.new(secret, ":".join(parts).encode(), hashlib.sha256).digest()


def select_question_ids(
    session_id: str, question_ids: list[str], count: int | None
) -> list[str] | None:
    """Случайная выборка ``count`` вопросов попытки (ТЗ §11), детерминированная по сессии.

    Возвращает id в авторском порядке экзамена либо ``None`` — «все вопросы экзамена».
    """
    if count is None or count <= 0 or count >= len(question_ids):
        return None
    ranked = sorted(question_ids, key=lambda qid: shuffle_digest(session_id, "select", qid))
    chosen = set(ranked[:count])
    return [qid for qid in question_ids if qid in chosen]


def frozen_policy(session: ExamSession) -> dict[str, str | None]:
    """Processing policy frozen at attempt creation (attempts before it are SERVER_ASSISTED)."""
    return {
        "processing_profile": session.processing_profile or "SERVER_ASSISTED",
        "policy_version": session.policy_version,
        "config_hash": session.config_hash,
    }


def lifecycle(session: ExamSession) -> LifecycleResponse:
    return LifecycleResponse(
        status=session.status,
        server_time=utc_now(),
        server_deadline=session.server_deadline,
        **frozen_policy(session),
    )
