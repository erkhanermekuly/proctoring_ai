"""Схемы домена прокторинга (фаза B): датчики в heartbeat, лента событий, сообщения
проктора, ручные инциденты, эскалация, завершение сессии, детали проверки личности и
апелляции. Классы прежних контрактов (события, evidence, инциденты) — в app.schemas."""

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.schemas import IncidentResponse

SensorState = Literal[
    "active", "inactive", "not_required", "starting", "unavailable", "stopped", "disabled"
]


class SensorSnapshot(BaseModel):
    """Состояние устройств студента из heartbeat (docs/api/contracts.md, «Прокторинг (F3)»)."""

    model_config = ConfigDict(extra="ignore")

    camera: SensorState | None = None
    microphone: SensorState | None = None
    screen: SensorState | None = None
    ai: SensorState | None = None
    ai_engine: str | None = Field(default=None, max_length=40)
    fps: float | None = Field(default=None, ge=0, le=120)
    fullscreen: bool | None = None
    visible: bool | None = None

    @field_validator("fps")
    @classmethod
    def round_fps(cls, value: float | None) -> float | None:
        return None if value is None else round(value, 1)


class HeartbeatRequest(BaseModel):
    sensors: SensorSnapshot | None = None


class SessionEventResponse(BaseModel):
    """Событие в ленте сессии для проверяющего (включая ручные события проктора)."""

    id: str
    sequence_number: int
    event_type: str
    source: str
    severity: str
    started_at: datetime
    ended_at: datetime | None
    confidence: float | None
    quality_score: float | None
    model_version: str | None
    payload: dict[str, Any]
    incident_id: str | None
    created_at: datetime


class ProctorMessageCreateRequest(BaseModel):
    body: str = Field(min_length=1, max_length=1000)

    @field_validator("body")
    @classmethod
    def not_blank(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Message must not be blank")
        return value


class ProctorMessageResponse(BaseModel):
    id: str
    session_id: str
    body: str
    created_at: datetime
    acknowledged_at: datetime | None
    sender_id: str
    sender_name: str | None = None


class StudentMessageResponse(BaseModel):
    """Сообщение проктора глазами студента: без сведений об отправителе."""

    id: str
    body: str
    created_at: datetime
    acknowledged_at: datetime | None


class ManualIncidentRequest(BaseModel):
    title: str = Field(min_length=3, max_length=255)
    severity: Literal["low", "medium", "high"] = "medium"
    note: str = Field(default="", max_length=2000)


class IncidentEscalateRequest(BaseModel):
    to: Literal["TEACHER", "COMMITTEE"]
    note: str = Field(min_length=3, max_length=2000)


class SessionTerminateRequest(BaseModel):
    reason: str = Field(min_length=10, max_length=2000)


class SessionTerminateResponse(BaseModel):
    session_id: str
    status: str
    submitted_at: datetime | None
    terminated_by: str | None
    termination_reason: str | None
    grading_status: str | None


class LivenessDetails(BaseModel):
    model_config = ConfigDict(extra="ignore")

    challenge: str = Field(min_length=1, max_length=40)
    passed: bool
    duration_ms: int = Field(ge=0, le=600_000)
    attempts: int | None = Field(default=None, ge=0, le=20)
    # Почему проверка не пройдена (TIMEOUT, DETECTOR_UNAVAILABLE, ...): решение за проктором.
    reason: str | None = Field(default=None, max_length=60)


class IdentityCaptureDetails(BaseModel):
    """Заголовок X-Identity-Details (base64url JSON ≤ 2 КБ): результат локальных проверок."""

    model_config = ConfigDict(extra="ignore")

    liveness: LivenessDetails | None = None
    quality: float | None = Field(default=None, ge=0, le=1)
    faces: int | None = Field(default=None, ge=0, le=20)
    confidence: float | None = Field(default=None, ge=0, le=1)
    model_version: str | None = Field(default=None, max_length=100)

    @field_validator("quality", "confidence")
    @classmethod
    def round_score(cls, value: float | None) -> float | None:
        return None if value is None else round(value, 4)


class IdentityCheckRow(BaseModel):
    """Снимок проверки личности для проверяющего (identity.review)."""

    id: str
    session_id: str
    method: str
    status: str
    media_type: str
    sha256: str
    size_bytes: int
    created_at: datetime
    reviewed_by: str | None
    reviewed_at: datetime | None
    deleted_at: datetime | None
    details: dict[str, Any] | None
    review_rationale: str | None


class IdentityStatusResponse(BaseModel):
    """Состояние проверки личности для студента (нужна ли повторная съёмка)."""

    status: Literal["NONE", "CAPTURED", "VERIFIED", "REJECTED"]
    check_id: str | None
    recapture_required: bool
    reviewed_at: datetime | None
    # Сравнение последнего снимка с эталоном: MATCH, MISMATCH, MANUAL_REVIEW (None — нет).
    decision: str | None = None
    # Состояние сессии: после подтверждения проверяющим IDENTITY_CHECK сменяется на READY.
    session_status: str | None = None


class AppealSummaryResponse(BaseModel):
    id: str
    incident_id: str
    session_id: str
    exam_id: str
    exam_title: str
    student_id: str
    student_name: str
    status: str
    rationale: str
    created_at: datetime
    resolved_by: str | None
    resolved_at: datetime | None
    resolution_rationale: str | None
    incident_title: str
    incident_severity: str
    incident_status: str
    primary_event_type: str | None


class AppealReviewEntry(BaseModel):
    id: str
    reviewer_id: str
    reviewer_name: str | None
    decision: str
    rationale: str
    previous_status: str
    created_at: datetime


class AppealEvidenceItem(BaseModel):
    id: str
    media_type: str
    codec: str
    duration_ms: int
    size_bytes: int
    started_at: datetime
    ended_at: datetime
    status: str
    url: str | None
    url_expires_at: datetime | None


class AppealSessionInfo(BaseModel):
    id: str
    exam_id: str
    exam_title: str
    status: str
    attempt_number: int
    started_at: datetime | None
    submitted_at: datetime | None


class AppealDetailResponse(AppealSummaryResponse):
    incident: IncidentResponse
    reviews: list[AppealReviewEntry]
    evidence: list[AppealEvidenceItem]
    session: AppealSessionInfo


class AppealResolveRequest(BaseModel):
    decision: Literal["UPHELD", "OVERTURNED"]
    rationale: str = Field(min_length=10, max_length=5000)
    # Необязателен: без ключа решение идемпотентно по самой апелляции (одно решение).
    idempotency_key: str | None = Field(default=None, min_length=8, max_length=64)


class StudentAppealResponse(BaseModel):
    id: str
    incident_id: str
    session_id: str
    exam_id: str
    exam_title: str
    incident_title: str
    primary_event_type: str | None
    status: str
    rationale: str
    created_at: datetime
    resolved_at: datetime | None
    resolution_rationale: str | None
