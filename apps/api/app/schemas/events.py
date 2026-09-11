"""Схемы ingestion событий прокторинга (ТЗ §13, §14, §23; контракт ClientProctoringEvent из packages/contracts)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from ..core.states import event_index
from .common import ORMModel

Severity = Literal["low", "medium", "high"]
ClientSource = Literal["client_ai", "client_browser", "client_sensor"]


class ClientEventIn(BaseModel):
    """Событие клиента: detector, model_version, confidence, quality, start/end, severity (ТЗ §13)."""

    client_event_id: str = Field(..., min_length=1, max_length=64, description="UUID события на клиенте — ключ идемпотентности")
    seq: int = Field(..., ge=0, description="sequence number offline-очереди (ТЗ §23)")
    event_type: str = Field(..., max_length=48)
    source: ClientSource = "client_ai"
    detector: str | None = Field(None, max_length=48)
    model_version: str | None = Field(None, max_length=64)
    confidence: float = Field(1.0, ge=0.0, le=1.0)
    quality_score: float = Field(1.0, ge=0.0, le=1.0)
    severity: Severity | None = Field(None, description="Если не задано — severity по каталогу")
    started_at: datetime
    ended_at: datetime | None = None
    payload: dict[str, Any] = Field(default_factory=dict)

    @field_validator("event_type")
    @classmethod
    def _known_event_type(cls, v: str) -> str:
        if v not in event_index():
            raise ValueError(f"Неизвестный тип события: {v}")
        return v

    @model_validator(mode="after")
    def _check_times(self) -> ClientEventIn:
        if self.ended_at is not None and self.ended_at < self.started_at:
            raise ValueError("ended_at не может быть раньше started_at")
        return self


class EventBatchIn(BaseModel):
    events: list[ClientEventIn] = Field(..., min_length=1, max_length=500)
    client_time: datetime | None = Field(None, description="Время клиента на момент отправки — для коррекции дрейфа часов")


class RejectedEvent(BaseModel):
    client_event_id: str
    seq: int
    reason: str


class RiskSummary(BaseModel):
    score: float
    level: str
    technical_score: float = 0.0


class EventBatchResult(BaseModel):
    accepted: int
    duplicates: int
    rejected: list[RejectedEvent]
    acked_event_seq: int
    server_time: datetime
    client_offset_ms: int | None = Field(None, description="Обнаруженный сдвиг часов клиента (мс), если > допуска")
    incidents_created: int = 0
    risk: RiskSummary | None = None


class EventOut(ORMModel):
    id: str
    session_id: str
    event_type: str
    source: str
    detector: str | None = None
    started_at: datetime
    ended_at: datetime | None = None
    confidence: float
    quality_score: float
    severity: str
    severity_score: int | None = Field(None, description="Вес нарушения OpenProctorAI, вычисленный сервером (ADR-022); технические — 0")
    is_technical: bool
    model_version: str | None = None
    payload: dict[str, Any] | None = Field(None, validation_alias="payload_json")
    incident_id: str | None = None
    client_event_id: str
    sequence_no: int
    client_received_offset_ms: int | None = None
    created_at: datetime
    created_by: str | None = None
