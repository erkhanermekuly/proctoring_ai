"""Схемы администрирования: системные настройки, retention, consent notice, сводка (ТЗ §10, §22)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field, field_validator

RETENTION_TARGETS = ("evidence", "identity_capture", "exports", "audit", "events", "notifications")


class SettingOut(BaseModel):
    key: str
    value: Any = None
    is_secret: bool = False
    scope: str = "organization"  # organization|global
    updated_by: str | None = None
    updated_at: datetime | None = None


class SettingIn(BaseModel):
    key: str = Field(..., min_length=1, max_length=128, pattern=r"^[a-zA-Z0-9_.:-]+$")
    value: Any = None
    is_secret: bool = False


class SettingsPut(BaseModel):
    settings: list[SettingIn] = Field(..., min_length=1, max_length=200)


class RetentionRuleOut(BaseModel):
    target: str
    days: int
    keep_confirmed_incidents: bool = True
    legal_hold_days: int | None = None
    min_quality: float | None = None
    scope: str = "organization"
    updated_by: str | None = None


class RetentionRuleIn(BaseModel):
    target: str
    days: int = Field(..., ge=1, le=3650)
    keep_confirmed_incidents: bool = True
    legal_hold_days: int | None = Field(None, ge=0, le=3650)
    min_quality: float | None = Field(None, ge=0.0, le=1.0)

    @field_validator("target")
    @classmethod
    def _target(cls, v: str) -> str:
        if v not in RETENTION_TARGETS:
            raise ValueError(f"Недопустимый target: {v}")
        return v


class RetentionPut(BaseModel):
    rules: list[RetentionRuleIn] = Field(..., min_length=1)


class ConsentNotice(BaseModel):
    version: str = Field(..., min_length=1, max_length=64)
    text: dict[str, str] = Field(..., description="Тексты уведомления по локалям ru/kk/en")
    scopes: list[str] = Field(default_factory=lambda: ["camera", "mic", "screen"])
    updated_at: datetime | None = None
    scope: str = "organization"

    @field_validator("text")
    @classmethod
    def _text(cls, v: dict[str, str]) -> dict[str, str]:
        if "ru" not in v or not v["ru"].strip():
            raise ValueError("Обязателен текст на русском языке (ru)")
        bad = set(v) - {"ru", "kk", "en"}
        if bad:
            raise ValueError(f"Неизвестные локали: {', '.join(sorted(bad))}")
        return v


class ConsentNoticePut(BaseModel):
    version: str = Field(..., min_length=1, max_length=64)
    text: dict[str, str]
    scopes: list[str] = Field(default_factory=lambda: ["camera", "mic", "screen"])

    _text = field_validator("text")(lambda v: ConsentNotice._text(v))


class AdminSummary(BaseModel):
    organization_id: str
    version: str
    environment: str
    saas_mode: bool
    users: dict[str, int]
    exams: dict[str, int]
    sessions: dict[str, int]
    incidents: dict[str, int]
    appeals: dict[str, int]
    notifications: dict[str, int]
    integrations: list[dict[str, Any]]
    policies: dict[str, int]
    ai_profiles: dict[str, int]
    server_time: datetime
