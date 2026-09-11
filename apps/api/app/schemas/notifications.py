"""Схемы уведомлений (ТЗ §17 Notification: email/SMS/internal)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field, field_validator

from .common import ORMModel


class NotificationOut(ORMModel):
    id: str
    channel: str
    template: str | None = None
    subject: str | None = None
    body: str
    status: str
    payload: dict[str, Any] | None = None
    sent_at: datetime | None = None
    read_at: datetime | None = None
    created_at: datetime


class NotificationSendIn(BaseModel):
    user_ids: list[str] = Field(default_factory=list, max_length=5000)
    group_ids: list[str] = Field(default_factory=list, max_length=200)
    channel: str = "internal"
    subject: str = Field(..., min_length=1, max_length=255)
    body: str = Field(..., min_length=1, max_length=5000)

    @field_validator("channel")
    @classmethod
    def _channel(cls, v: str) -> str:
        if v not in ("email", "sms", "internal"):
            raise ValueError("Канал должен быть email, sms или internal")
        return v


class NotificationSendOut(BaseModel):
    queued: int
    notification_ids: list[str]
