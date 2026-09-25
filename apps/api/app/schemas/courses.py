"""Схемы курсов (ТЗ §8)."""

from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, Field

from .common import ORMModel


class CourseCreate(BaseModel):
    """Обязательно только название: код генерируется из него, если не задан явно."""

    code: str | None = Field(None, min_length=1, max_length=64)
    title: str = Field(..., min_length=1, max_length=255)
    description: str | None = None
    department_id: str | None = None
    external_id: str | None = None


class CourseUpdate(BaseModel):
    code: str | None = Field(None, min_length=1, max_length=64)
    title: str | None = Field(None, min_length=1, max_length=255)
    description: str | None = None
    department_id: str | None = None
    external_id: str | None = None
    is_archived: bool | None = None


class CourseOut(ORMModel):
    id: str
    organization_id: str
    department_id: str | None = None
    code: str
    title: str
    description: str | None = None
    owner_id: str
    external_id: str | None = None
    is_archived: bool
    created_at: datetime
    updated_at: datetime
