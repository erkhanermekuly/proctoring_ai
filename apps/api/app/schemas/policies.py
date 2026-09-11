"""Схемы политик прокторинга (ТЗ §10: глобальные и шаблонные политики, версионирование)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

from ..core.states import ProctoringMode
from .common import ORMModel


class PolicyOut(ORMModel):
    id: str
    organization_id: str | None = None
    name: str
    version: str
    is_template: bool
    is_default: bool
    is_active: bool
    mode: str
    detectors: dict[str, Any]
    thresholds: dict[str, Any] | None = None
    identity: dict[str, Any] | None = None
    evidence: dict[str, Any] | None = None
    offline: dict[str, Any] | None = None
    browser: dict[str, Any] | None = None
    privacy: dict[str, Any] | None = None
    inference: dict[str, Any] | None = None
    sensitivity: dict[str, Any] | None = Field(None, description="Чувствительность OpenProctorAI (ADR-022): gaze_sensitivity, head_movement_sensitivity, phone_detection_sensitivity, multiple_person_sensitivity, audio_sensitivity, tab_switch_sensitivity — 0–100; object_confidence — 0.10–0.85; detect_noise — bool. Отсутствующие ключи — значения по умолчанию")
    ai_profile_id: str | None = None
    created_by: str | None = None
    created_at: datetime
    updated_at: datetime


class PolicyCreate(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    mode: ProctoringMode = ProctoringMode.HYBRID
    template_id: str | None = Field(None, description="Скопировать секции из существующей политики/шаблона")
    detectors: dict[str, bool] | None = None
    thresholds: dict[str, Any] | None = None
    identity: dict[str, Any] | None = None
    evidence: dict[str, Any] | None = None
    offline: dict[str, Any] | None = None
    browser: dict[str, Any] | None = None
    privacy: dict[str, Any] | None = None
    inference: dict[str, Any] | None = None
    sensitivity: dict[str, Any] | None = Field(None, description="Чувствительность OpenProctorAI (ADR-022): gaze_sensitivity, head_movement_sensitivity, phone_detection_sensitivity, multiple_person_sensitivity, audio_sensitivity, tab_switch_sensitivity — 0–100; object_confidence — 0.10–0.85; detect_noise — bool. Отсутствующие ключи — значения по умолчанию")
    ai_profile_id: str | None = None
    is_template: bool = False


class PolicyUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=128)
    mode: ProctoringMode | None = None
    detectors: dict[str, bool] | None = None
    thresholds: dict[str, Any] | None = None
    identity: dict[str, Any] | None = None
    evidence: dict[str, Any] | None = None
    offline: dict[str, Any] | None = None
    browser: dict[str, Any] | None = None
    privacy: dict[str, Any] | None = None
    inference: dict[str, Any] | None = None
    sensitivity: dict[str, Any] | None = Field(None, description="Чувствительность OpenProctorAI (ADR-022): gaze_sensitivity, head_movement_sensitivity, phone_detection_sensitivity, multiple_person_sensitivity, audio_sensitivity, tab_switch_sensitivity — 0–100; object_confidence — 0.10–0.85; detect_noise — bool. Отсутствующие ключи — значения по умолчанию")
    ai_profile_id: str | None = None
    change_note: str | None = Field(None, max_length=1000)


class PolicyDefaults(BaseModel):
    defaults: dict[str, PolicyOut]
    default_mode: str = "HYBRID"
