"""Схемы управления локализацией (ТЗ §10, §27: ru/kk/en)."""

from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, Field

LOCALES = ("ru", "kk", "en")


class LocalizationEntry(BaseModel):
    locale: str
    key: str
    value: str
    updated_by: str | None = None
    updated_at: datetime | None = None


class LocalizationOverview(BaseModel):
    locales: list[str]
    default_locale: str
    overrides: dict[str, dict[str, str]]
    entries: list[LocalizationEntry]


class LocaleStrings(BaseModel):
    locale: str
    organization: str | None = None
    strings: dict[str, str]
    updated_at: datetime | None = None


class LocaleStringsPut(BaseModel):
    strings: dict[str, str] = Field(..., min_length=1, max_length=2000)
