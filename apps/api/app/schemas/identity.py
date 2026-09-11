"""Схемы идентификации и liveness (ТЗ §12)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from .common import ORMModel

CheckType = Literal["face_verify", "liveness_passive", "liveness_active", "periodic"]


class IdentityCheckIn(BaseModel):
    check_type: CheckType
    confidence: float | None = Field(None, ge=0, le=1, description="similarity / liveness score от клиентской модели")
    quality_score: float | None = Field(None, ge=0, le=1)
    model_version: str | None = Field(None, max_length=64)
    challenge: dict[str, Any] | None = None
    capture_media_id: str | None = None
    client_result: Literal["passed", "failed", "retry"] | None = Field(None, description="локальная оценка клиента; сервер принимает итоговое решение по порогу")
    reason: str | None = Field(None, max_length=255)


class IdentityCheckOut(ORMModel):
    id: str
    session_id: str
    user_id: str
    check_type: str
    result: str
    confidence: float | None = None
    quality_score: float | None = None
    threshold: float | None = None
    model_version: str | None = None
    challenge: dict[str, Any] | None = None
    reference_media_id: str | None = None
    capture_media_id: str | None = None
    reason: str | None = None
    created_at: datetime


class IdentityResult(BaseModel):
    check: IdentityCheckOut
    identity_status: str
    session_status: str
    attempts: int
    max_attempts: int
    next_challenge: dict[str, Any] | None = None
    message: str
    server_time: datetime
