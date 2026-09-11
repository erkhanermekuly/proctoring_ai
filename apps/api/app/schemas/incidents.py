"""Схемы инцидентов, review, эскалации и объединённой временной шкалы (ТЗ §9, §15, §16, §35)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from .common import ORMModel
from .events import EventOut, Severity

ReviewDecision = Literal["CONFIRMED", "REJECTED", "INCONCLUSIVE"]


class ManualIncidentIn(BaseModel):
    severity: Severity = "medium"
    comment: str = Field(..., min_length=1, max_length=2000)
    observed_type: str | None = Field(None, max_length=48, description="Тип нарушения по каталогу, который наблюдал проктор (метка)")
    started_at: datetime | None = None
    ended_at: datetime | None = None


class ReviewIn(BaseModel):
    decision: ReviewDecision
    comment: str | None = Field(None, max_length=4000)
    severity_override: Severity | None = None


class EscalateIn(BaseModel):
    to: Literal["teacher", "committee"]
    comment: str | None = Field(None, max_length=4000)


class ResolveIn(BaseModel):
    comment: str | None = Field(None, max_length=4000)


class IncidentReviewOut(ORMModel):
    id: str
    incident_id: str
    reviewer_id: str
    reviewer_role: str | None = None
    decision: str
    previous_status: str
    new_status: str
    comment: str | None = None
    severity_override: str | None = None
    created_at: datetime


class MediaBrief(ORMModel):
    id: str
    media_kind: str
    status: str
    started_at: datetime | None = None
    ended_at: datetime | None = None
    trigger_at: datetime | None = None
    duration_ms: int | None = None
    size_bytes: int | None = None
    content_type: str | None = None
    codec: str | None = None
    sha256_verified: bool = False
    uploaded_at: datetime | None = None


class IncidentOut(ORMModel):
    id: str
    organization_id: str
    session_id: str
    exam_id: str
    incident_type: str
    family: str | None = None
    status: str
    severity: str
    base_severity: str | None = None
    is_technical: bool
    escalated: bool
    started_at: datetime
    ended_at: datetime | None = None
    summary: str | None = None
    factors: dict[str, Any] | None = None
    risk_contribution: float
    max_confidence: float | None = None
    mean_quality: float | None = None
    created_by: str | None = None
    source: str
    escalated_to: str | None = None
    escalated_by: str | None = None
    escalated_at: datetime | None = None
    last_decision: str | None = None
    last_reviewed_at: datetime | None = None
    evidence_expected: bool
    group_key: str | None = None
    created_at: datetime
    updated_at: datetime


class IncidentDetail(IncidentOut):
    events: list[EventOut] = Field(default_factory=list)
    reviews: list[IncidentReviewOut] = Field(default_factory=list)
    media: list[MediaBrief] = Field(default_factory=list)
    student: dict[str, Any] | None = None
    session_status: str | None = None


class TimelineItem(BaseModel):
    ts: datetime
    kind: Literal["event", "incident", "review", "media", "status", "message"]
    id: str | None = None
    title: str
    severity: str | None = None
    is_technical: bool | None = None
    ended_at: datetime | None = None
    data: dict[str, Any] = Field(default_factory=dict)


class TimelineOut(BaseModel):
    session_id: str
    items: list[TimelineItem]
    server_time: datetime
