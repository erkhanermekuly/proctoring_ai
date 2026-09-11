"""Схемы апелляций (ТЗ §4, §7, §35)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field

from .common import ORMModel


class AppealCreate(BaseModel):
    session_id: str
    incident_id: str | None = None
    reason: str = Field(..., min_length=10, max_length=8000)
    attachments: list[str] = Field(default_factory=list, max_length=20, description="media_id загруженных файлов (answer_file)")


class AppealDecisionIn(BaseModel):
    status: Literal["UNDER_REVIEW", "ACCEPTED", "REJECTED"]
    decision_comment: str | None = Field(None, max_length=8000)


class AppealOut(ORMModel):
    id: str
    organization_id: str
    session_id: str
    incident_id: str | None = None
    student_id: str
    reason: str
    status: str
    decision_comment: str | None = None
    decided_by: str | None = None
    decided_at: datetime | None = None
    attachments: list[Any] | None = None
    created_at: datetime
    updated_at: datetime


class AppealDetail(AppealOut):
    exam_id: str | None = None
    exam_title: str | None = None
    incident: dict[str, Any] | None = None
    student: dict[str, Any] | None = None
