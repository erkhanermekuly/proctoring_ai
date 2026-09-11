"""Схемы банков вопросов и вопросов (ТЗ §8, §11)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field, model_validator

from ..models.exam import QuestionType
from .common import ORMModel


class BankCreate(BaseModel):
    title: str = Field(..., min_length=1, max_length=255)
    description: str | None = None
    course_id: str | None = None
    categories: list[str] | None = None


class BankUpdate(BaseModel):
    title: str | None = Field(None, min_length=1, max_length=255)
    description: str | None = None
    course_id: str | None = None
    categories: list[str] | None = None
    is_archived: bool | None = None


class BankOut(ORMModel):
    id: str
    organization_id: str
    course_id: str | None = None
    owner_id: str
    title: str
    description: str | None = None
    categories: list[Any] | None = None
    is_archived: bool
    exam_id: str | None = None  # собственный банк экзамена (вопросы созданы на вкладке «Вопросы» экзамена)
    question_count: int = 0
    created_at: datetime
    updated_at: datetime


class OptionIn(BaseModel):
    id: str | None = None
    text: str = Field(..., min_length=1)
    is_correct: bool = False
    match_key: str | None = None
    payload: dict[str, Any] | None = None


class OptionOut(ORMModel):
    id: str
    text: str
    is_correct: bool
    order_index: int
    match_key: str | None = None
    payload: dict[str, Any] | None = None


class OptionPublic(ORMModel):
    """Вариант ответа для студента — без is_correct."""

    id: str
    text: str
    match_key: str | None = None
    payload: dict[str, Any] | None = None


class QuestionBase(BaseModel):
    question_type: QuestionType
    text: str = Field(..., min_length=1)
    explanation: str | None = None
    category: str | None = Field(None, max_length=128)
    tags: list[str] | None = None
    difficulty: int = Field(3, ge=1, le=5)
    default_points: float = Field(1.0, gt=0)
    config: dict[str, Any] | None = None
    media_file_id: str | None = None
    media_url: str | None = None
    options: list[OptionIn] = Field(default_factory=list)

    @model_validator(mode="after")
    def _validate_by_type(self) -> QuestionBase:
        validate_question_config(self.question_type, self.config or {}, [o.model_dump() for o in self.options])
        return self


class QuestionCreate(QuestionBase):
    pass


class QuestionUpdate(BaseModel):
    text: str | None = None
    explanation: str | None = None
    category: str | None = None
    tags: list[str] | None = None
    difficulty: int | None = Field(None, ge=1, le=5)
    default_points: float | None = Field(None, gt=0)
    config: dict[str, Any] | None = None
    media_file_id: str | None = None
    media_url: str | None = None
    options: list[OptionIn] | None = None
    is_active: bool | None = None


class QuestionOut(ORMModel):
    id: str
    bank_id: str
    question_type: QuestionType
    text: str
    explanation: str | None = None
    category: str | None = None
    tags: list[Any] | None = None
    difficulty: int
    default_points: float
    config: dict[str, Any] | None = None
    media_file_id: str | None = None
    media_url: str | None = None
    version: int
    is_active: bool
    created_by: str | None = None
    stats: dict[str, Any] | None = None
    options: list[OptionOut] = Field(default_factory=list)
    created_at: datetime
    updated_at: datetime


class QuestionImportResult(BaseModel):
    created: int
    skipped: int
    errors: list[dict[str, Any]] = Field(default_factory=list)


class QuestionStats(BaseModel):
    question_id: str
    attempts: int
    correct: int
    mean_score_ratio: float | None = None
    p_value: float | None = Field(None, description="Доля верных ответов (сложность)")
    discrimination: float | None = Field(None, description="Корреляция балла за вопрос с итоговым баллом")


def validate_question_config(qtype: QuestionType, config: dict[str, Any], options: list[dict[str, Any]]) -> None:
    """Валидация конфигурации по типу вопроса (ТЗ §11)."""
    correct = [o for o in options if o.get("is_correct")]
    if qtype == QuestionType.SINGLE_CHOICE:
        if len(options) < 2 or len(correct) != 1:
            raise ValueError("single_choice: минимум 2 варианта и ровно один правильный")
    elif qtype == QuestionType.MULTIPLE_CHOICE:
        if len(options) < 2 or len(correct) < 1:
            raise ValueError("multiple_choice: минимум 2 варианта и хотя бы один правильный")
    elif qtype == QuestionType.TRUE_FALSE:
        if len(options) != 2 or len(correct) != 1:
            raise ValueError("true_false: ровно 2 варианта и один правильный")
    elif qtype == QuestionType.SHORT_TEXT:
        acc = config.get("accepted_answers")
        if acc is not None and (not isinstance(acc, list) or not all(isinstance(a, str) for a in acc)):
            raise ValueError("short_text: accepted_answers должен быть списком строк")
    elif qtype == QuestionType.ESSAY:
        if config.get("min_words") is not None and int(config["min_words"]) < 0:
            raise ValueError("essay: min_words ≥ 0")
    elif qtype == QuestionType.NUMERIC:
        if "answer" not in config:
            raise ValueError("numeric: требуется config.answer")
        float(config["answer"])
        if float(config.get("tolerance", 0)) < 0:
            raise ValueError("numeric: tolerance ≥ 0")
    elif qtype == QuestionType.MATCHING:
        pairs = config.get("pairs")
        if not isinstance(pairs, list) or len(pairs) < 2 or not all(isinstance(p, dict) and p.get("left") and p.get("right") for p in pairs):
            raise ValueError("matching: config.pairs — минимум 2 пары {left, right}")
    elif qtype == QuestionType.ORDERING:
        items = config.get("items")
        if not isinstance(items, list) or len(items) < 2:
            raise ValueError("ordering: config.items — минимум 2 элемента в правильном порядке")
    elif qtype == QuestionType.FILL_IN_THE_BLANK:
        blanks = config.get("blanks")
        if not isinstance(blanks, list) or not blanks or not all(isinstance(b, dict) and b.get("key") and isinstance(b.get("accepted"), list) for b in blanks):
            raise ValueError("fill_in_the_blank: config.blanks — список {key, accepted:[...]}")
    elif qtype == QuestionType.FILE_UPLOAD:
        exts = config.get("allowed_extensions", [])
        if not isinstance(exts, list):
            raise ValueError("file_upload: allowed_extensions — список расширений")
