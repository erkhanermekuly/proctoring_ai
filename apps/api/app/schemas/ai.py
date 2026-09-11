"""Схемы AI-моделей, версий и профилей чувствительности (ТЗ §10, §15, §32)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

from .common import ORMModel
from .risk import PreviewEventIn


class AIModelVersionOut(ORMModel):
    id: str
    model_id: str
    version: str
    artifact_url: str | None = None
    sha256: str | None = None
    size_bytes: int | None = None
    metrics: dict[str, Any] | None = None
    thresholds: dict[str, Any] | None = None
    supported_backends: list[Any] | None = None
    is_active: bool
    released_at: datetime | None = None
    notes: str | None = None
    created_at: datetime


class AIModelOut(ORMModel):
    id: str
    code: str
    name: str
    task: str
    vendor: str | None = None
    runtime: str | None = None
    description: str | None = None
    limitations: str | None = None
    versions: list[AIModelVersionOut] = Field(default_factory=list)
    active_version: str | None = None


class AIModelUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=128)
    description: str | None = None
    limitations: str | None = None


class AIModelVersionCreate(BaseModel):
    version: str = Field(..., min_length=1, max_length=64)
    artifact_url: str | None = Field(None, max_length=1024)
    sha256: str | None = Field(None, pattern="^[0-9a-f]{64}$")
    size_bytes: int | None = Field(None, ge=0)
    metrics: dict[str, Any] | None = None
    thresholds: dict[str, Any] | None = None
    supported_backends: list[str] | None = None
    notes: str | None = None
    activate: bool = False


class AIProfileOut(ORMModel):
    id: str
    organization_id: str | None = None
    name: str
    kind: str
    version: str
    rule_version: str | None = None
    config: dict[str, Any]
    disabled_signals: list[Any] | None = None
    is_active: bool
    is_default: bool
    is_system: bool = False
    created_by: str | None = None
    change_note: str | None = None
    created_at: datetime
    updated_at: datetime


class AIProfileCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    base: str = Field("balanced", description="low|balanced|strict либо id существующего профиля")
    config: dict[str, Any] = Field(default_factory=dict, description="Переопределения (weights, gammas, levels, window_seconds…)")
    disabled_signals: list[str] = Field(default_factory=list)
    change_note: str | None = Field(None, max_length=1000)


class AIProfileUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=128)
    config: dict[str, Any] | None = None
    disabled_signals: list[str] | None = None
    change_note: str | None = Field(None, max_length=1000)


class AIProfilePreviewIn(BaseModel):
    events: list[PreviewEventIn] = Field(default_factory=list)
    disabled_signals: list[str] = Field(default_factory=list)
    at: float | datetime | None = None
    timeline_step: float = Field(5.0, gt=0, le=600)


class AICatalog(BaseModel):
    rule_version: str
    events: list[dict[str, Any]]
    signals: dict[str, Any]
    detectors: list[str]
    profiles: list[str]
