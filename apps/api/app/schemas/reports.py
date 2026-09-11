"""Схемы отчётов и экспорта (ТЗ §8, §17 Reporting, §37)."""

from __future__ import annotations

from typing import Any

from pydantic import BaseModel


class SessionReportOut(BaseModel):
    report_type: str = "session"
    generated_at: Any = None
    student: dict[str, Any]
    exam: dict[str, Any]
    session: dict[str, Any]
    score: dict[str, Any]
    questions: list[dict[str, Any]]
    identity_checks: list[dict[str, Any]]
    risk: dict[str, Any]
    incidents: list[dict[str, Any]]
    incident_summary: dict[str, Any]
    technical: dict[str, Any]
    risk_timeline: list[dict[str, Any]]
    versions: dict[str, Any]
    notes: list[str]
    evidence: list[dict[str, Any]] | None = None


class ExamReportOut(BaseModel):
    report_type: str = "exam"
    generated_at: Any = None
    exam: dict[str, Any]
    participants: dict[str, Any]
    scores: dict[str, Any]
    incidents: dict[str, Any]
    risk_distribution: dict[str, int]
    sessions: list[dict[str, Any]]
    questions: list[dict[str, Any]]


class ExportOut(BaseModel):
    media_id: str
    url: str
    expires_in: int
    filename: str
    content_type: str
    size_bytes: int
    sha256: str


class QuestionQualityRow(BaseModel):
    question_id: str
    text: str
    question_type: str | None = None
    attempts: int
    mean_ratio: float | None = None
    difficulty_index: float | None = None
    discrimination: float | None = None
    flag: str | None = None
