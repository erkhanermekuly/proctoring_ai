"""Схемы сессий экзамена, ответов, результатов (ТЗ §7, §11, §18, §23, §35)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from .common import ORMModel
from .questions import OptionPublic


class SessionCreate(BaseModel):
    exam_id: str
    client_info: dict[str, Any] | None = None


class SessionQuestionOut(BaseModel):
    """Вопрос в сессии: без правильных ответов; варианты в порядке option_orders."""

    question_id: str
    position: int
    section_id: str
    question_type: str
    text: str
    points: float
    media_url: str | None = None
    media_file_id: str | None = None
    options: list[OptionPublic] = Field(default_factory=list)
    config: dict[str, Any] = Field(default_factory=dict, description="Публичная часть конфигурации (matching left/right, ordering items, blanks keys, file limits)")


class AnswerState(BaseModel):
    question_id: str
    answer: dict[str, Any] | None = None
    version: int
    updated_at: datetime
    is_final: bool = False


class SessionRequirements(BaseModel):
    require_identity: bool
    require_screen_share: bool
    require_fullscreen: bool
    require_camera: bool
    require_mic: bool
    block_copy_paste: bool
    lockdown_level: str
    proctoring_mode: str
    detectors: dict[str, Any] = Field(default_factory=dict)
    thresholds: dict[str, Any] = Field(default_factory=dict)
    identity: dict[str, Any] = Field(default_factory=dict)
    evidence: dict[str, Any] = Field(default_factory=dict)
    offline: dict[str, Any] = Field(default_factory=dict)
    inference: dict[str, Any] = Field(default_factory=dict)
    privacy: dict[str, Any] = Field(default_factory=dict)
    sensitivity: dict[str, Any] = Field(
        default_factory=dict,
        description="Чувствительность детекторов OpenProctorAI из snapshot политики (ADR-022): gaze_sensitivity, head_movement_sensitivity, phone_detection_sensitivity, "
        "multiple_person_sensitivity, audio_sensitivity, tab_switch_sensitivity (0–100), object_confidence (0.10–0.85), detect_noise (bool)",
    )
    risk_profile: dict[str, Any] = Field(default_factory=dict)
    model_versions: dict[str, Any] = Field(default_factory=dict)
    consent_notice_version: str | None = None
    heartbeat_seconds: int = 10


class SessionOut(BaseModel):
    id: str
    exam_id: str
    exam_title: str
    user_id: str
    attempt_no: int
    status: str
    proctoring_mode: str
    identity_status: str
    started_at: datetime | None = None
    deadline_at: datetime | None = None
    remaining_seconds: int | None = None
    submitted_at: datetime | None = None
    completed_at: datetime | None = None
    terminated_at: datetime | None = None
    termination_reason: str | None = None
    consent_accepted_at: datetime | None = None
    consent_version: str | None = None
    system_check: dict[str, Any] | None = None
    sensor_status: dict[str, Any] | None = None
    last_event_seq: int
    reconnect_count: int
    offline_seconds_total: int
    policy_version: str | None = None
    ai_profile_version: str | None = None
    grading_status: str
    score: float | None = None
    max_score: float | None = None
    requirements: SessionRequirements
    questions: list[SessionQuestionOut] = Field(default_factory=list)
    answers: list[AnswerState] = Field(default_factory=list)
    server_time: datetime
    extra_time_minutes: int = 0
    duration_minutes: int = 0
    exam_instructions: str | None = None
    exam_rules_text: str | None = None
    allowed_materials: list[Any] | None = None
    # AI-вердикт OpenProctorAI и решение человека (ADR-022) — только для сотрудников; студенту — лишь annulled
    verdict: str | None = Field(None, description="passed|failed|suspicious|warning|violation — авто-вердикт (вспомогательная оценка)")
    verdict_override: str | None = Field(None, description="passed|annulled — решение человека («Засчитать»/«Аннулировать»)")
    override_reason: str | None = None
    override_by: str | None = None
    override_at: datetime | None = None
    ai_summary: dict[str, Any] | None = Field(None, description="total_violations, total_severity, effective_severity, violation_types, type_counts, score_percent, pass_mark, analysis_version, computed_at")
    annulled: bool = False


class SessionBrief(ORMModel):
    id: str
    exam_id: str
    user_id: str
    attempt_no: int
    status: str
    proctoring_mode: str
    identity_status: str
    started_at: datetime | None = None
    deadline_at: datetime | None = None
    completed_at: datetime | None = None
    score: float | None = None
    max_score: float | None = None
    grading_status: str
    risk_score: float
    risk_level: str
    created_at: datetime
    # AI-вердикт OpenProctorAI и решение человека (ADR-022) — только для сотрудников; студенту — лишь annulled
    verdict: str | None = Field(None, description="passed|failed|suspicious|warning|violation — авто-вердикт (вспомогательная оценка)")
    verdict_override: str | None = Field(None, description="passed|annulled — решение человека («Засчитать»/«Аннулировать»)")
    override_reason: str | None = None
    override_by: str | None = None
    override_at: datetime | None = None
    ai_summary: dict[str, Any] | None = Field(None, description="total_violations, total_severity, effective_severity, violation_types, type_counts, score_percent, pass_mark, analysis_version, computed_at")
    annulled: bool = False


class SystemCheckIn(BaseModel):
    camera: dict[str, Any] | None = None
    mic: dict[str, Any] | None = None
    browser: dict[str, Any] | None = None
    screen: dict[str, Any] | None = None
    network: dict[str, Any] | None = None
    performance: dict[str, Any] | None = None
    ai_backend: str | None = Field(None, description="webgpu|wasm|cpu|off")
    ai_fallback: bool = False
    passed: bool = True
    client_info: dict[str, Any] | None = None


class ConsentIn(BaseModel):
    notice_version: str = Field(..., min_length=1, max_length=64)
    scopes: list[str] = Field(default_factory=lambda: ["camera", "mic", "screen"])
    accepted: bool = True


class AnswerIn(BaseModel):
    question_id: str
    answer: dict[str, Any] | None = None
    idempotency_key: str = Field(..., min_length=8, max_length=64)
    client_timestamp: datetime | None = None
    base_version: int | None = Field(None, ge=0)


class AnswerBatchIn(BaseModel):
    answers: list[AnswerIn] = Field(..., min_length=1, max_length=200)
    source: str = Field("online", pattern="^(online|offline_sync)$")


class AnswerAck(BaseModel):
    question_id: str
    version: int
    server_timestamp: datetime
    accepted: bool
    duplicate: bool = False
    reason: str | None = None


class AnswerBatchOut(BaseModel):
    results: list[AnswerAck]
    server_time: datetime
    deadline_at: datetime | None = None
    status: str


class SubmitIn(BaseModel):
    confirm: bool = Field(..., description="Подтверждение завершения (ТЗ §7)")


class HeartbeatIn(BaseModel):
    seq: int = Field(0, ge=0)
    last_event_seq: int | None = Field(None, ge=0)
    client_time: datetime | None = None
    sensor_status: dict[str, Any] | None = None


class SyncOut(BaseModel):
    session_id: str
    status: str
    server_time: datetime
    deadline_at: datetime | None = None
    remaining_seconds: int | None = None
    acked_event_seq: int
    answers: list[AnswerState]


class GradeIn(BaseModel):
    score: float = Field(..., ge=0)
    comment: str | None = Field(None, max_length=4000)


class OverrideIn(BaseModel):
    answer: dict[str, Any] | None = None
    score: float | None = Field(None, ge=0)
    reason: str = Field(..., min_length=10, max_length=4000, description="Обязательное обоснование административной процедуры (ТЗ §11)")


class ResultOption(BaseModel):
    id: str
    text: str


class ResultQuestion(BaseModel):
    question_id: str
    position: int
    question_type: str
    text: str
    max_points: float
    # варианты и публичная часть конфигурации нужны, чтобы показать ответ словами,
    # а не сырым JSON: id варианта → его текст, индексы → подписи (ТЗ §27)
    options: list[ResultOption] = Field(default_factory=list)
    config: dict[str, Any] = Field(default_factory=dict)
    answer: dict[str, Any] | None = None
    auto_score: float | None = None
    manual_score: float | None = None
    score: float | None = None
    grading_status: str
    grader_comment: str | None = None
    correct_answer: dict[str, Any] | None = None
    explanation: str | None = None


class ResultsOut(BaseModel):
    session_id: str
    exam_id: str
    exam_title: str
    status: str
    grading_status: str
    score: float | None = None
    max_score: float | None = None
    percent: float | None = None
    passed: bool | None = None
    pass_score_percent: float | None = None
    visible: bool
    visibility_reason: str | None = None
    released_at: datetime | None = None
    started_at: datetime | None = None
    completed_at: datetime | None = None
    questions: list[ResultQuestion] = Field(default_factory=list)
    appeals_enabled: bool = False
    appeal_deadline: datetime | None = None
    server_time: datetime
    annulled: bool = Field(False, description="Результат аннулирован решением человека (ADR-022); тогда passed=false. AI-вердикт и риск здесь не раскрываются")


class VerdictOverrideIn(BaseModel):
    action: Literal["passed", "annulled"] = Field(..., description="passed — «Засчитать», annulled — «Аннулировать»")
    reason: str = Field(..., min_length=3, max_length=2000, description="Обязательное обоснование решения (аудит)")


class VerdictOut(BaseModel):
    session_id: str
    # AI-вердикт OpenProctorAI и решение человека (ADR-022) — только для сотрудников; студенту — лишь annulled
    verdict: str | None = Field(None, description="passed|failed|suspicious|warning|violation — авто-вердикт (вспомогательная оценка)")
    verdict_override: str | None = Field(None, description="passed|annulled — решение человека («Засчитать»/«Аннулировать»)")
    override_reason: str | None = None
    override_by: str | None = None
    override_at: datetime | None = None
    ai_summary: dict[str, Any] | None = Field(None, description="total_violations, total_severity, effective_severity, violation_types, type_counts, score_percent, pass_mark, analysis_version, computed_at")
    annulled: bool = False
