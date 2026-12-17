"""Схемы авторинга, назначений, проверки, результатов и статистики (F2a).

Модуль импортирует ``app.schemas`` (но не наоборот). Контракт — docs/api/contracts.md,
«Авторинг, проверка, результаты, статистика (F2a)».
"""

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, computed_field, model_validator

from app.question_rules import is_manually_graded
from app.schemas import (
    DETAILS_MAX_BYTES,
    AnswerOptionInput,
    QuestionCreateRequest,
    QuestionResponse,
    ensure_json_size,
)
from app.schemas_delivery import StudentExamResponse

EXPORT_FORMAT = "proctoring-questions/v1"
ResultsVisibilityValue = Literal["HIDDEN", "AFTER_GRADING", "IMMEDIATE"]


class ApiErrorDetail(BaseModel):
    """``detail`` ошибок с кодом (app.errors.api_error); доп. поля зависят от кода."""

    model_config = ConfigDict(extra="allow")

    code: str
    message: str


class ApiErrorResponse(BaseModel):
    detail: ApiErrorDetail


def error_responses(spec: dict[int, list[str]]) -> dict[int | str, dict[str, Any]]:
    """Описание кодов ошибок эндпоинта для OpenAPI: ``{409: ["EXAM_NOT_EDITABLE"]}``."""
    return {
        status: {"model": ApiErrorResponse, "description": "Error codes: " + ", ".join(codes)}
        for status, codes in sorted(spec.items())
    }


# --- Банки и вопросы ---------------------------------------------------------------------------


class QuestionBankUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=255)
    description: str | None = Field(default=None, max_length=4000)


class QuestionUpdateRequest(QuestionCreateRequest):
    """PUT /questions/{id}: полная замена содержимого; ``bank_id`` — перенос в другой свой банк."""

    bank_id: str | None = None  # type: ignore[assignment]


class QuestionAttachmentInfo(BaseModel):
    id: str
    filename: str
    media_type: str
    size_bytes: int
    sha256: str | None = None
    # Короткоживущая ссылка /api/v1/media/<token> для предпросмотра.
    url: str | None = None
    expires_at: datetime | None = None


class AuthoringQuestionResponse(QuestionResponse):
    """Вопрос для автора банка и надзора: с правильным ответом и служебными полями."""

    correct_answer_json: Any | None
    is_active: bool
    created_by: str
    created_at: datetime
    updated_at: datetime | None
    # Вопрос входит в опубликованный или архивный экзамен: содержимое менять нельзя
    # (PUT → 409 QUESTION_IN_USE), можно дублировать.
    in_use: bool = False
    exam_count: int = 0
    attachments: list[QuestionAttachmentInfo] = Field(default_factory=list)

    @computed_field  # type: ignore[prop-decorator]
    @property
    def manual_grading(self) -> bool:
        """Ответы проверяет человек: ESSAY, IMAGE_FILE, SHORT_TEXT без эталонных ответов."""
        return is_manually_graded(self.question_type, self.correct_answer_json)


class QuestionImportItem(BaseModel):
    """Элемент ``questions`` формата proctoring-questions/v1."""

    model_config = ConfigDict(extra="ignore")

    question_type: str = Field(min_length=1, max_length=40)
    prompt: str = Field(min_length=1, max_length=20000)
    content: dict[str, Any] | None = None
    correct_answer: Any | None = None
    options: list[AnswerOptionInput] = Field(default_factory=list, max_length=100)
    points: float = Field(default=1, gt=0, le=10000)
    difficulty: str | None = Field(default=None, max_length=32)
    tags: list[str] = Field(default_factory=list, max_length=30)

    @model_validator(mode="after")
    def validate_sizes(self) -> "QuestionImportItem":
        if not self.prompt.strip():
            raise ValueError("prompt must not be blank")
        if any(len(tag) > 64 for tag in self.tags):
            raise ValueError("tags must be at most 64 characters")
        if self.content is not None:
            ensure_json_size(self.content, DETAILS_MAX_BYTES, "content")
        if self.correct_answer is not None:
            ensure_json_size(self.correct_answer, DETAILS_MAX_BYTES, "correct_answer")
        return self


class QuestionImportRequest(BaseModel):
    model_config = ConfigDict(extra="ignore")

    format: str = Field(max_length=64)
    # Элементы проверяются по отдельности: ошибки одного не мешают остальным.
    questions: list[dict[str, Any]] = Field(max_length=2000)


class QuestionImportError(BaseModel):
    index: int
    code: str
    message: str
    problems: list[dict[str, Any]] = Field(default_factory=list)


class QuestionImportResponse(BaseModel):
    created: int
    errors: list[QuestionImportError]
    dry_run: bool = False
    question_ids: list[str] = Field(default_factory=list)


class QuestionExportItem(BaseModel):
    question_type: str
    prompt: str
    content: dict[str, Any] | None
    correct_answer: Any | None
    options: list[AnswerOptionInput]
    points: float
    difficulty: str | None
    tags: list[str]


class QuestionBankExportInfo(BaseModel):
    name: str
    description: str | None


class QuestionBankExport(BaseModel):
    format: Literal["proctoring-questions/v1"] = EXPORT_FORMAT
    exported_at: datetime
    bank: QuestionBankExportInfo
    questions: list[QuestionExportItem]


class QuestionAttachmentUploadResponse(BaseModel):
    id: str
    filename: str
    media_type: str
    size_bytes: int
    sha256: str


# --- Экзамены --------------------------------------------------------------------------------

NON_NULLABLE_EXAM_FIELDS = frozenset(
    {
        "title",
        "starts_at",
        "ends_at",
        "duration_minutes",
        "max_attempts",
        "randomize_questions",
        "randomize_options",
        "question_ids",
        "consent_version",
        "requires_camera",
        "requires_microphone",
        "requires_screen_share",
        "requires_identity_check",
        "results_visibility",
    }
)


class ExamUpdateRequest(BaseModel):
    """PATCH /exams/{id} (только DRAFT). Переданные поля заменяют текущие значения;
    ``question_ids`` задаёт полный список и порядок вопросов."""

    title: str | None = Field(default=None, min_length=2, max_length=255)
    description: str | None = Field(default=None, max_length=10000)
    starts_at: datetime | None = None
    ends_at: datetime | None = None
    duration_minutes: int | None = Field(default=None, gt=0, le=1440)
    max_attempts: int | None = Field(default=None, ge=1, le=100)
    randomize_questions: bool | None = None
    randomize_options: bool | None = None
    question_ids: list[str] | None = Field(default=None, max_length=1000)
    consent_version: str | None = Field(default=None, min_length=1, max_length=64)
    requires_camera: bool | None = None
    requires_microphone: bool | None = None
    requires_screen_share: bool | None = None
    requires_identity_check: bool | None = None
    allowed_materials: str | None = Field(default=None, max_length=10000)
    results_visibility: ResultsVisibilityValue | None = None
    policy_id: str | None = Field(default=None, max_length=36)
    # Правила прокторинга экзамена (app.session_rules.ExamProctoringRules; 422
    # EXAM_PROCTORING_INVALID); null — снова следовать политике.
    proctoring: dict[str, Any] | None = None
    questions_per_attempt: int | None = Field(default=None, ge=1, le=1000)
    # null — отвязать экзамен от банка (вопросы остаются в экзамене).
    question_bank_id: str | None = Field(default=None, max_length=36)

    @model_validator(mode="after")
    def validate_nulls(self) -> "ExamUpdateRequest":
        nulls = sorted(
            name
            for name in self.model_fields_set & NON_NULLABLE_EXAM_FIELDS
            if getattr(self, name) is None
        )
        if nulls:
            raise ValueError(f"Fields must not be null: {', '.join(nulls)}")
        if self.question_ids is not None and len(set(self.question_ids)) != len(self.question_ids):
            raise ValueError("question_ids must be unique")
        if self.proctoring is not None:
            ensure_json_size(self.proctoring, DETAILS_MAX_BYTES, "proctoring")
        return self


class ServerTimeResponse(BaseModel):
    server_time: datetime


class StudentExamDetailResponse(StudentExamResponse):
    """GET /exams/{id} для студента: без автора и вопросов (вопросы — только в сессии)."""

    questions: list[dict[str, Any]] = Field(default_factory=list)


# --- Назначения -------------------------------------------------------------------------------


class GroupRef(BaseModel):
    id: str
    name: str


class AssignmentSessionRef(BaseModel):
    id: str
    attempt_number: int
    status: str
    grading_status: str | None
    submitted_at: datetime | None


class ExamAssignmentRow(BaseModel):
    id: str
    exam_id: str
    student_id: str
    student_name: str
    student_email: str
    groups: list[GroupRef]
    attempts_used: int
    last_session: AssignmentSessionRef | None
    extra_time_minutes: int
    accommodations: dict[str, Any] | None
    assigned_at: datetime
    assigned_by: str
    # Повторный доступ: выданные попытки сверх лимита экзамена, итоговый лимит, личный срок.
    extra_attempts: int = 0
    attempts_allowed: int = 1
    access_until: datetime | None = None


class ExamGroupAssignmentRow(BaseModel):
    """Группа, которой назначен экзамен (постоянная связь): состав и условия для новых."""

    group_id: str
    name: str
    code: str | None
    # Активные студенты группы и сколько из них уже назначено на экзамен.
    member_count: int
    assigned_count: int
    extra_time_minutes: int
    accommodations: dict[str, Any] | None
    assigned_at: datetime


class ExamAssignmentPage(BaseModel):
    items: list[ExamAssignmentRow]
    total: int
    limit: int
    offset: int


class ExamAssignmentUpdateRequest(BaseModel):
    extra_time_minutes: int | None = Field(default=None, ge=0, le=600)
    # Схема — app.session_rules.Accommodations; null — удалить приспособления.
    accommodations: dict[str, Any] | None = None

    @model_validator(mode="after")
    def validate_size(self) -> "ExamAssignmentUpdateRequest":
        if not self.model_fields_set:
            raise ValueError("Nothing to update")
        if "extra_time_minutes" in self.model_fields_set and self.extra_time_minutes is None:
            raise ValueError("extra_time_minutes must not be null")
        if self.accommodations is not None:
            ensure_json_size(self.accommodations, DETAILS_MAX_BYTES, "accommodations")
        return self


class RetakeRequest(BaseModel):
    """Повторная попытка для студентов, которые уже прошли экзамен (новая, с чистыми ответами)."""

    assignment_ids: list[str] = Field(min_length=1, max_length=500)
    reason: str = Field(min_length=10, max_length=1000)
    # Личный срок доступа; обязателен, если окно экзамена уже закрыто.
    access_until: datetime | None = None


class RetakeSkipped(BaseModel):
    assignment_id: str
    reason: str


class RetakeResponse(BaseModel):
    granted: list[ExamAssignmentRow]
    skipped: list[RetakeSkipped]


# --- ИИ-генерация вопросов банка ----------------------------------------------------------------


class QuestionGenerationRequest(BaseModel):
    """POST /question-banks/{id}/generation: тема и число вопросов с одним правильным ответом."""

    topic: str = Field(min_length=3, max_length=500)
    count: int = Field(default=40, ge=1, le=200)
    language: Literal["ru", "kk", "en"] = "ru"

    @model_validator(mode="after")
    def validate_topic(self) -> "QuestionGenerationRequest":
        if not self.topic.strip():
            raise ValueError("topic must not be blank")
        return self


class GeneratedQuestionRef(BaseModel):
    """Вопрос, созданный заданием генерации, — чтобы экзамен добавил его к себе без
    перечитывания банка (как элемент списка вопросов экзамена в мастере)."""

    id: str
    prompt: str
    question_type: str
    points: float


class QuestionGenerationJobResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    bank_id: str
    topic: str
    language: str
    requested: int
    created_count: int
    status: str
    error: str | None = None
    created_at: datetime
    finished_at: datetime | None = None
    # Созданные заданием активные вопросы по порядку (question_ids_json).
    questions: list[GeneratedQuestionRef] = Field(default_factory=list)


class QuestionGenerationStateResponse(BaseModel):
    """Доступна ли генерация (настроена модель) и последние задания банка."""

    enabled: bool
    max_per_job: int
    jobs: list[QuestionGenerationJobResponse]
