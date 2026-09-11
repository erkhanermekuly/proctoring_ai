"""Схемы консоли проктора (ТЗ §9, §18)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from .incidents import IncidentOut
from .risk import SessionRiskOut


class ProctorExamOut(BaseModel):
    id: str
    title: str
    status: str
    proctoring_mode: str
    window_start: datetime | None = None
    window_end: datetime | None = None
    duration_minutes: int
    owner_id: str
    course_id: str | None = None
    sessions_total: int = 0
    sessions_active: int = 0
    sessions_offline: int = 0
    sessions_completed: int = 0
    high_risk: int = 0
    open_incidents: int = 0
    live_video_allowed: bool = False
    screen_monitoring: bool = False


class ParticipantUser(BaseModel):
    id: str
    full_name: str
    student_id: str | None = None


class LastEvent(BaseModel):
    id: str
    event_type: str
    severity: str
    is_technical: bool
    started_at: datetime
    ended_at: datetime | None = None
    incident_id: str | None = None


class ParticipantRisk(BaseModel):
    score: float
    level: str
    academic_score: float = 0.0
    technical_score: float = 0.0
    top_factors: list[Any] = Field(default_factory=list)


class LiveParticipant(BaseModel):
    session_id: str
    exam_id: str
    user: ParticipantUser
    status: str
    identity_status: str
    proctoring_mode: str
    started_at: datetime | None = None
    deadline_at: datetime | None = None
    sensor_status: dict[str, Any] | None = None
    risk: ParticipantRisk
    incident_counts: dict[str, int] = Field(default_factory=dict)
    last_events: list[LastEvent] = Field(default_factory=list)
    last_heartbeat_at: datetime | None = None
    offline: bool = False
    offline_since: datetime | None = None
    reconnect_count: int = 0
    live_video_allowed: bool = False
    screen_monitoring: bool = False
    ai_fallback: bool = False


class LiveOut(BaseModel):
    exam_id: str
    server_time: datetime
    total: int
    participants: list[LiveParticipant]


class MessageIn(BaseModel):
    kind: Literal["warning", "info"] = "warning"
    text: str | None = Field(None, max_length=1000)
    template: str | None = Field(None, max_length=64, description="Ключ нейтрального шаблона (см. proctor.MESSAGE_TEMPLATES)")
    locale: str | None = Field(None, max_length=8)


class MessageOut(BaseModel):
    id: str
    session_id: str
    sender_id: str | None = None
    sender_role: str | None = None
    kind: str
    text: str
    locale: str | None = None
    created_at: datetime
    delivered_at: datetime | None = None
    read_at: datetime | None = None


class TerminateIn(BaseModel):
    reason: str = Field(..., min_length=3, max_length=255)


class SessionCard(BaseModel):
    participant: LiveParticipant
    exam: dict[str, Any]
    risk: SessionRiskOut | None = None
    incidents: list[IncidentOut] = Field(default_factory=list)
    messages: list[MessageOut] = Field(default_factory=list)
    identity_checks: list[dict[str, Any]] = Field(default_factory=list)
    media_count: int = 0
    server_time: datetime
    # AI-вердикт OpenProctorAI и решение человека (ADR-022), staff-представление
    verdict: str | None = None
    verdict_override: str | None = None
    override_reason: str | None = None
    override_at: datetime | None = None
    ai_summary: dict[str, Any] | None = None
