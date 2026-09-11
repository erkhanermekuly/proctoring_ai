"""Схемы экзаменов, секций, назначений, статистики (ТЗ §8, §18)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field, model_validator

from ..core.states import ExamStatus, ProctoringMode
from ..models.exam import OfflinePolicy, ResultsVisibility
from .common import ORMModel
from .questions import QuestionCreate


class ExamBase(BaseModel):
    title: str = Field(..., min_length=1, max_length=255)
    description: str | None = None
    instructions: str | None = None
    rules_text: str | None = None
    course_id: str | None = None
    window_start: datetime | None = None
    window_end: datetime | None = None
    duration_minutes: int = Field(60, ge=1, le=24 * 60)
    max_attempts: int = Field(1, ge=1, le=20)
    shuffle_questions: bool = False
    shuffle_options: bool = False
    pass_score_percent: float | None = Field(None, ge=0, le=100)
    proctoring_mode: ProctoringMode = ProctoringMode.HYBRID
    policy_id: str | None = None
    ai_profile_id: str | None = None
    detectors: dict[str, bool] | None = None
    allowed_materials: list[str] | None = None
    allowed_urls: list[str] | None = None
    results_visibility: ResultsVisibility = ResultsVisibility.AFTER_REVIEW
    appeals_enabled: bool = True
    appeal_window_hours: int = Field(72, ge=0, le=24 * 30)
    offline_policy: OfflinePolicy = OfflinePolicy.CONTINUE
    offline_grace_seconds: int = Field(300, ge=0, le=3600)
    require_identity: bool = True
    require_screen_share: bool = True
    require_fullscreen: bool = True
    require_camera: bool = True
    require_mic: bool = True
    block_copy_paste: bool = True
    lockdown_level: str = Field("web", pattern="^(web|seb)$")
    external_id: str | None = None

    @model_validator(mode="after")
    def _window(self) -> ExamBase:
        if self.window_start and self.window_end and self.window_end <= self.window_start:
            raise ValueError("window_end должен быть позже window_start")
        return self


class ExamCreate(ExamBase):
    pass


class ExamUpdate(BaseModel):
    title: str | None = Field(None, min_length=1, max_length=255)
    description: str | None = None
    instructions: str | None = None
    rules_text: str | None = None
    course_id: str | None = None
    window_start: datetime | None = None
    window_end: datetime | None = None
    duration_minutes: int | None = Field(None, ge=1, le=24 * 60)
    max_attempts: int | None = Field(None, ge=1, le=20)
    shuffle_questions: bool | None = None
    shuffle_options: bool | None = None
    pass_score_percent: float | None = Field(None, ge=0, le=100)
    proctoring_mode: ProctoringMode | None = None
    policy_id: str | None = None
    ai_profile_id: str | None = None
    detectors: dict[str, bool] | None = None
    allowed_materials: list[str] | None = None
    allowed_urls: list[str] | None = None
    results_visibility: ResultsVisibility | None = None
    appeals_enabled: bool | None = None
    appeal_window_hours: int | None = Field(None, ge=0, le=24 * 30)
    offline_policy: OfflinePolicy | None = None
    offline_grace_seconds: int | None = Field(None, ge=0, le=3600)
    require_identity: bool | None = None
    require_screen_share: bool | None = None
    require_fullscreen: bool | None = None
    require_camera: bool | None = None
    require_mic: bool | None = None
    block_copy_paste: bool | None = None
    lockdown_level: str | None = Field(None, pattern="^(web|seb)$")
    external_id: str | None = None


class SectionQuestionIn(BaseModel):
    question_id: str
    points: float | None = Field(None, gt=0)


class SectionCreate(BaseModel):
    title: str = Field(..., min_length=1, max_length=255)
    bank_id: str | None = None
    random_count: int | None = Field(None, ge=1)
    shuffle_questions: bool | None = None
    points_override: float | None = Field(None, gt=0)
    questions: list[SectionQuestionIn] = Field(default_factory=list)


class ExamQuestionCreate(QuestionCreate):
    """Вопрос, созданный прямо в экзамене: сохраняется в собственный банк экзамена и сразу добавляется в секцию."""

    section_id: str | None = Field(None, description="Секция экзамена; по умолчанию — секция «Вопросы» собственного банка (создаётся автоматически)")


class SectionUpdate(BaseModel):
    title: str | None = None
    bank_id: str | None = None
    random_count: int | None = Field(None, ge=0)
    shuffle_questions: bool | None = None
    points_override: float | None = Field(None, gt=0)
    questions: list[SectionQuestionIn] | None = None
    order_index: int | None = Field(None, ge=0)


class SectionQuestionOut(BaseModel):
    id: str
    question_id: str
    order_index: int
    points: float | None = None
    question_type: str
    text: str
    difficulty: int
    category: str | None = None
    default_points: float | None = None  # баллы вопроса, если в секции не переопределены


class SectionOut(ORMModel):
    id: str
    exam_id: str
    title: str
    order_index: int
    bank_id: str | None = None
    random_count: int | None = None
    shuffle_questions: bool | None = None
    points_override: float | None = None
    questions: list[SectionQuestionOut] = Field(default_factory=list)


class ExamOut(ORMModel):
    id: str
    organization_id: str
    course_id: str | None = None
    owner_id: str
    title: str
    description: str | None = None
    instructions: str | None = None
    rules_text: str | None = None
    status: ExamStatus
    window_start: datetime | None = None
    window_end: datetime | None = None
    duration_minutes: int
    max_attempts: int
    shuffle_questions: bool
    shuffle_options: bool
    pass_score_percent: float | None = None
    proctoring_mode: ProctoringMode
    policy_id: str | None = None
    ai_profile_id: str | None = None
    detectors: dict[str, Any] | None = None
    allowed_materials: list[Any] | None = None
    allowed_urls: list[Any] | None = None
    results_visibility: ResultsVisibility
    appeals_enabled: bool
    appeal_window_hours: int
    offline_policy: OfflinePolicy
    offline_grace_seconds: int
    require_identity: bool
    require_screen_share: bool
    require_fullscreen: bool
    require_camera: bool
    require_mic: bool
    block_copy_paste: bool
    lockdown_level: str
    external_id: str | None = None
    version: int
    published_at: datetime | None = None
    created_at: datetime
    updated_at: datetime
    sections: list[SectionOut] = Field(default_factory=list)
    question_count: int = 0
    max_score: float = 0.0


class ExamStudentView(BaseModel):
    """Представление экзамена для студента (без ответов): правила, окно, требования (ТЗ §7)."""

    id: str
    title: str
    description: str | None = None
    instructions: str | None = None
    rules_text: str | None = None
    course_id: str | None = None
    status: ExamStatus
    window_start: datetime | None = None
    window_end: datetime | None = None
    duration_minutes: int
    max_attempts: int
    attempts_used: int = 0
    attempts_left: int = 0
    proctoring_mode: ProctoringMode
    allowed_materials: list[Any] | None = None
    allowed_urls: list[Any] | None = None
    results_visibility: ResultsVisibility
    appeals_enabled: bool
    requirements: dict[str, Any]
    question_count: int = 0
    active_session_id: str | None = None
    can_start: bool = False
    reason: str | None = None
    server_time: datetime


class AssignmentCreate(BaseModel):
    user_ids: list[str] = Field(default_factory=list)
    group_ids: list[str] = Field(default_factory=list)
    window_start: datetime | None = None
    window_end: datetime | None = None
    max_attempts: int | None = Field(None, ge=1, le=20)
    extra_time_minutes: int = Field(0, ge=0, le=600)
    accommodations: dict[str, Any] | None = Field(None, description="например {disabled_detectors: ['gaze_proxy','head_pose']}")
    proctor_ids: list[str] | None = None

    @model_validator(mode="after")
    def _targets(self) -> AssignmentCreate:
        if not self.user_ids and not self.group_ids:
            raise ValueError("Укажите user_ids или group_ids")
        return self


class AssignmentOut(ORMModel):
    id: str
    exam_id: str
    user_id: str | None = None
    group_id: str | None = None
    assigned_by: str | None = None
    window_start: datetime | None = None
    window_end: datetime | None = None
    max_attempts: int | None = None
    extra_time_minutes: int
    accommodations: dict[str, Any] | None = None
    proctor_ids: list[Any] | None = None
    is_active: bool
    created_at: datetime


class ExamStats(BaseModel):
    exam_id: str
    assigned: int
    sessions_total: int
    completed: int
    in_progress: int
    terminated: int
    mean_score: float | None = None
    median_score: float | None = None
    max_score: float | None = None
    pass_rate: float | None = None
    score_distribution: list[dict[str, Any]] = Field(default_factory=list)
    risk_distribution: dict[str, int] = Field(default_factory=dict)
    incidents_by_type: dict[str, int] = Field(default_factory=dict)
    questions: list[dict[str, Any]] = Field(default_factory=list)


class ResultRow(BaseModel):
    session_id: str
    user_id: str
    full_name: str
    student_id: str | None = None
    attempt_no: int
    status: str
    score: float | None = None
    max_score: float | None = None
    percent: float | None = None
    passed: bool | None = None
    grading_status: str
    risk_score: float
    risk_level: str
    confirmed_incidents: int = 0
    started_at: datetime | None = None
    completed_at: datetime | None = None
    results_released_at: datetime | None = None
    # AI-вердикт OpenProctorAI и решение человека (ADR-022), staff-представление
    verdict: str | None = None
    verdict_override: str | None = None
    override_reason: str | None = None
    override_at: datetime | None = None
    ai_summary: dict[str, Any] | None = None
    annulled: bool = False


class GradingItem(BaseModel):
    session_id: str
    user_id: str
    full_name: str
    question_id: str
    question_type: str
    question_text: str
    answer: dict[str, Any] | None = None
    max_points: float
    manual_score: float | None = None
    grader_comment: str | None = None
    grading_status: str
