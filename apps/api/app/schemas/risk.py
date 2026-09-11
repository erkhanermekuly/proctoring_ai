"""Схемы session risk и объяснимости (ТЗ §15, §27)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

from .common import ORMModel


class RiskFactor(BaseModel):
    signal: str
    s: float
    q: float
    w: float
    contribution: float
    event_ids: list[str] = Field(default_factory=list)


class SessionRiskOut(ORMModel):
    session_id: str
    score: float
    peak_score: float
    level: str
    academic_score: float
    technical_score: float
    top_factors: list[Any] | None = None
    incident_counts: dict[str, Any] | None = None
    confirmed_incidents: int
    rejected_incidents: int
    profile_version: str | None = None
    rule_version: str | None = None
    updated_at: datetime


class RiskExplanation(BaseModel):
    """Объяснение risk score: contributing signals, interactions, technical, unconfirmed (ТЗ §15, §27)."""

    session_id: str
    session_status: str
    risk: SessionRiskOut | None = None
    evaluated_at: datetime
    reference: str = Field("now", description="now — текущее значение активной сессии; peak — момент максимума завершённой")
    score: float
    raw_score: float
    level: str
    academic_score: float
    technical_score: float
    contributions: list[RiskFactor]
    interactions: list[dict[str, Any]]
    technical: list[RiskFactor]
    unconfirmed: list[RiskFactor]
    profile: dict[str, Any]
    excluded_incidents: int = Field(0, description="Инциденты со статусом REJECTED (или отменённые апелляцией), исключённые из риска")
    evidence_trigger: bool = False


class RiskTimelinePoint(BaseModel):
    at: datetime
    score: float
    raw_score: float
    level: str
    technical_score: float
    top_factors: list[Any] | None = None


class RiskTimelineOut(BaseModel):
    session_id: str
    profile_version: str | None = None
    rule_version: str | None = None
    points: list[RiskTimelinePoint]


class PreviewEventIn(BaseModel):
    id: str | None = None
    event_type: str
    started_at: float | datetime
    ended_at: float | datetime | None = None
    confidence: float = Field(1.0, ge=0.0, le=1.0)
    quality: float = Field(1.0, ge=0.0, le=1.0)
    severity: str | None = None
    source: str = "client_ai"


class RiskPreviewIn(BaseModel):
    profile: str | dict[str, Any] = Field("balanced", description="Имя профиля (low|balanced|strict) либо конфигурация Custom")
    disabled_signals: list[str] = Field(default_factory=list)
    events: list[PreviewEventIn] = Field(..., min_length=0, max_length=2000)
    at: float | datetime | None = Field(None, description="Момент оценки; по умолчанию — конец последнего события")
    timeline_step: float = Field(5.0, gt=0.0, le=600.0)


class RiskPreviewOut(BaseModel):
    profile: dict[str, Any]
    result: dict[str, Any]
    incidents: list[dict[str, Any]]
    timeline: list[dict[str, Any]]
