import functools
import ipaddress
import json
import socket
from datetime import datetime
from typing import Any, Literal
from urllib.parse import urlsplit

from pydantic import (
    AliasChoices,
    BaseModel,
    ConfigDict,
    EmailStr,
    Field,
    field_validator,
    model_validator,
)

from app.config import get_settings
from app.event_catalog import MODEL_VERSIONS_BY_POLICY
from app.models import ExamStatus, QuestionType, SessionStatus
from app.schemas_delivery import (
    DeliveryExamResponse,
    LastSessionSummary,
    ProctoringBlockResponse,
    StudentExamResponse,
)
from app.schemas_directory import DirectoryStudentsRequest

# Пределы размера JSON-значений: каждая ревизия ответа неизменяема, поэтому без лимита
# один клиент может раздуть базу.
ANSWER_VALUE_MAX_BYTES = 64 * 1024
EVENT_PAYLOAD_MAX_BYTES = 8 * 1024
DETAILS_MAX_BYTES = 16 * 1024
INTEGRATION_CONFIG_MAX_BYTES = 32 * 1024


def json_size(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode())


def ensure_json_size(value: Any, limit: int, name: str) -> None:
    if json_size(value) > limit:
        raise ValueError(f"{name} exceeds {limit} bytes")


class HealthResponse(BaseModel):
    status: Literal["ok"]
    service: str
    version: str
    timestamp: datetime


class DependencyState(BaseModel):
    status: Literal["ok", "error"]
    detail: str | None = None


class ReadinessResponse(BaseModel):
    status: Literal["ready", "not_ready"]
    dependencies: dict[str, DependencyState]
    timestamp: datetime


class LoginRequest(BaseModel):
    """``email`` — e-mail локальной учётной записи или логин Active Directory (``ivanov``,
    ``KAZTBU\\ivanov``, ``ivanov@kaztbu.edu.kz``), если вход через AD настроен."""

    organization_slug: str = Field(min_length=2, max_length=100)
    dev_admin: bool = False
    email: str = Field(min_length=1, max_length=320)
    password: str = Field(min_length=1, max_length=128)

    @field_validator("email")
    @classmethod
    def strip_login(cls, value: str) -> str:
        value = value.strip()
        if not value or any(ord(char) < 32 for char in value):
            raise ValueError("login is empty or contains control characters")
        return value


class RefreshRequest(BaseModel):
    """Тело необязательно: браузер передаёт refresh-токен в HttpOnly cookie.

    Длина ограничена: JWT refresh-токена занимает ~0,5 КБ, мегабайты мусора не должны
    доходить до декодера и хеширования.
    """

    refresh_token: str | None = Field(default=None, min_length=20, max_length=2048)


class TokenResponse(BaseModel):
    """Access-токен для памяти вкладки. Refresh-токен — только в HttpOnly cookie, в теле его
    нет: XSS не должен получать долгоживущий секрет. ``expires_in`` — секунды жизни
    access-токена от момента ответа: клиент планирует обновление по собственным часам, а не
    по абсолютному ``access_expires_at`` (часы ПК студента бывают сбиты на минуты).
    ``setup_required`` — незавершённая настройка учётной записи (PASSWORD_CHANGE_REQUIRED,
    MFA_ENROLLMENT_REQUIRED, FACE_ENROLLMENT_REQUIRED): до неё доступны только /auth/* и
    /account/*."""

    access_token: str
    token_type: Literal["bearer"] = "bearer"
    expires_in: int
    setup_required: str | None = None
    access_expires_at: datetime
    refresh_expires_at: datetime


class RoleResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    code: str
    name: str


class UserGroupRef(BaseModel):
    id: str
    name: str


class UserResponse(BaseModel):
    """Пользователь организации. Поля состояния учётной записи (MFA, смена пароля, вход)
    заполняются для /auth/me и для администраторов (``users.manage``); остальным
    читателям списка (``users.read``) они не отдаются (минимизация данных, ТЗ §22)."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    organization_id: str
    # Не EmailStr: адрес уже сохранён, а служебные зоны (ключи LMS на .invalid, каталог AD на
    # .local) проверку ввода не проходят и роняли весь список пользователей.
    email: str
    full_name: str
    status: str
    roles: list[RoleResponse]
    permissions: list[str] = Field(default_factory=list)
    created_at: datetime
    must_change_password: bool = False
    # Срок временного пароля; вместе с must_change_password — администраторам и владельцу группы.
    temporary_password_expires_at: datetime | None = None
    relaxed_dev_password: bool = False
    mfa_enabled: bool = False
    mfa_required: bool = False
    # Эталон лица: сохранён ли и обязателен ли он для ролей пользователя.
    face_enrolled: bool = False
    face_required: bool = False
    # Профиль обработки организации (только /auth/me): действует уже при первом входе.
    processing_profile: str | None = None
    groups: list[UserGroupRef] = Field(default_factory=list)
    last_login_at: datetime | None = None


class UserCreateRequest(BaseModel):
    email: EmailStr
    full_name: str = Field(min_length=2, max_length=255)
    # Политика паролей (длина, e-mail, частые пароли) проверяется в эндпоинте:
    # 422 PASSWORD_TOO_WEAK с причинами.
    password: str = Field(min_length=1, max_length=128)
    role_codes: list[str] = Field(default_factory=list, max_length=10)
    # Пароль задаёт администратор, поэтому по умолчанию он временный: при первом входе
    # пользователь обязан его сменить.
    must_change_password: bool = True
    group_ids: list[str] = Field(default_factory=list, max_length=50)


class UserRoleUpdateRequest(BaseModel):
    role_codes: list[str] = Field(min_length=1, max_length=10)


class UserListResponse(BaseModel):
    items: list[UserResponse]
    total: int
    limit: int
    offset: int


class AuditLogResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    actor_id: str | None
    actor_name: str | None = None
    actor_email: str | None = None
    action: str
    object_type: str
    object_id: str | None
    old_values: dict[str, Any] | None
    new_values: dict[str, Any] | None
    ip_address: str | None
    device_metadata: str | None
    correlation_id: str | None
    created_at: datetime


class QuestionBankCreateRequest(BaseModel):
    name: str = Field(min_length=2, max_length=255)
    description: str | None = Field(default=None, max_length=4000)


class QuestionBankResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    name: str
    description: str | None
    created_at: datetime
    created_by: str | None = None
    # Число активных вопросов банка (заполняется в списке банков).
    question_count: int | None = None


class AnswerOptionInput(BaseModel):
    text: str = Field(min_length=1, max_length=4000)


class AnswerOptionResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    text: str
    position: int


class QuestionCreateRequest(BaseModel):
    """Вопрос в каноническом формате (docs/api/contracts.md, «Канонические форматы»).

    Здесь — только форма и размеры; смысловая проверка ``correct_answer``, вариантов и
    ``content`` по типу — ``app.question_rules`` (422 ``QUESTION_INVALID`` со списком ошибок).
    """

    bank_id: str
    question_type: QuestionType
    prompt: str = Field(min_length=1, max_length=20000)
    content: dict[str, Any] | None = None
    correct_answer: Any | None = None
    options: list[AnswerOptionInput] = Field(default_factory=list, max_length=100)
    points: float = Field(default=1, gt=0, le=10000)
    difficulty: str | None = Field(default=None, max_length=32)
    tags: list[str] = Field(default_factory=list, max_length=30)

    @model_validator(mode="after")
    def validate_sizes(self) -> "QuestionCreateRequest":
        if not self.prompt.strip():
            raise ValueError("prompt must not be blank")
        if any(len(tag) > 64 for tag in self.tags):
            raise ValueError("tags must be at most 64 characters")
        if self.content is not None:
            ensure_json_size(self.content, DETAILS_MAX_BYTES, "content")
        if self.correct_answer is not None:
            ensure_json_size(self.correct_answer, DETAILS_MAX_BYTES, "correct_answer")
        return self


class QuestionResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    bank_id: str
    question_type: str
    prompt: str
    content_json: dict[str, Any] | None
    points: float
    difficulty: str | None
    tags_json: list[str] | None
    options: list[AnswerOptionResponse]


class ExamQuestionResponse(QuestionResponse):
    """Вопрос экзамена в ответе сотрудникам: без эталона, но с признаком ручной проверки
    (ESSAY, IMAGE_FILE, SHORT_TEXT без эталонных ответов), чтобы автор видел, какие баллы
    появятся только после проверки."""

    manual_grading: bool = False


class ExamCreateRequest(BaseModel):
    title: str = Field(min_length=2, max_length=255)
    description: str | None = Field(default=None, max_length=10000)
    starts_at: datetime
    ends_at: datetime
    duration_minutes: int = Field(gt=0, le=1440)
    max_attempts: int = Field(default=1, ge=1, le=100)
    randomize_questions: bool = False
    randomize_options: bool = False
    # Черновик можно создать без вопросов; публикация требует хотя бы один.
    question_ids: list[str] = Field(default_factory=list, max_length=1000)
    consent_version: str = Field(default="1.0", min_length=1, max_length=64)
    requires_camera: bool = True
    requires_microphone: bool = True
    # None — как в настройках организации (по умолчанию студент показывает весь экран, иначе
    # проктор и преподаватель видят только камеру).
    requires_screen_share: bool | None = None
    # Сверка лица с эталоном перед экзаменом включена по умолчанию.
    requires_identity_check: bool = True
    allowed_materials: str | None = Field(default=None, max_length=10000)
    # По умолчанию балл виден студенту сразу после сдачи; до ручной проверки открытых
    # вопросов он предварительный.
    results_visibility: Literal["HIDDEN", "AFTER_GRADING", "IMMEDIATE"] = "IMMEDIATE"
    # Версия политики прокторинга своей организации; None — активная политика.
    policy_id: str | None = Field(default=None, max_length=36)
    # Правила прокторинга самого экзамена (схема — app.session_rules.ExamProctoringRules,
    # проверяется в эндпоинте: 422 EXAM_PROCTORING_INVALID); None — действует политика.
    proctoring: dict[str, Any] | None = None
    # Случайная выборка: сколько вопросов получает попытка (None — все).
    questions_per_attempt: int | None = Field(default=None, ge=1, le=1000)
    # Экзамен по предмету: все активные вопросы банка входят в экзамен автоматически.
    question_bank_id: str | None = Field(default=None, max_length=36)

    @model_validator(mode="after")
    def validate_window(self) -> "ExamCreateRequest":
        if self.ends_at <= self.starts_at:
            raise ValueError("ends_at must be later than starts_at")
        if len(set(self.question_ids)) != len(self.question_ids):
            raise ValueError("question_ids must be unique")
        if self.proctoring is not None:
            ensure_json_size(self.proctoring, DETAILS_MAX_BYTES, "proctoring")
        return self


class ExamSummaryResponse(BaseModel):
    """Экзамен без вопросов: списки, назначения студента, мониторинг."""

    model_config = ConfigDict(from_attributes=True)

    id: str
    title: str
    description: str | None
    status: ExamStatus
    starts_at: datetime
    ends_at: datetime
    duration_minutes: int
    max_attempts: int
    consent_version: str
    requires_camera: bool
    requires_microphone: bool
    requires_screen_share: bool
    requires_identity_check: bool
    created_by: str
    created_at: datetime
    randomize_questions: bool = False
    randomize_options: bool = False
    allowed_materials: str | None = None
    results_visibility: str = "IMMEDIATE"
    policy_id: str | None = None
    # Правила прокторинга экзамена (exams.proctoring_json, нормализованные); None — политика.
    proctoring: dict[str, Any] | None = Field(
        default=None, validation_alias=AliasChoices("proctoring", "proctoring_json")
    )
    questions_per_attempt: int | None = None
    question_bank_id: str | None = None
    updated_at: datetime | None = None
    # Заполняются в ответах сотрудникам: число вопросов и право управлять экзаменом.
    question_count: int | None = None
    can_manage: bool | None = None


class ExamResponse(ExamSummaryResponse):
    questions: list[ExamQuestionResponse]


class ExamAssignmentRequest(BaseModel):
    """Назначение студентов и/или групп (берутся участники группы с ролью STUDENT)."""

    student_ids: list[str] = Field(default_factory=list, max_length=10000)
    directory: DirectoryStudentsRequest | None = None
    group_ids: list[str] = Field(default_factory=list, max_length=500)
    extra_time_minutes: int = Field(default=0, ge=0, le=600)
    # Схема — app.session_rules.Accommodations (проверяется в эндпоинте:
    # 422 ACCOMMODATIONS_INVALID).
    accommodations: dict[str, Any] | None = None

    @model_validator(mode="after")
    def validate_targets(self) -> "ExamAssignmentRequest":
        if not self.student_ids and not self.group_ids and not self.directory:
            raise ValueError("student_ids or group_ids is required")
        if self.accommodations is not None:
            ensure_json_size(self.accommodations, DETAILS_MAX_BYTES, "accommodations")
        return self


class ExamAssignmentResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    exam_id: str
    student_id: str
    assigned_at: datetime
    extra_time_minutes: int = 0
    accommodations: dict[str, Any] | None = None


class ExamStaffRequest(BaseModel):
    user_ids: list[str] = Field(min_length=1, max_length=500)
    role: Literal["TEACHER", "PROCTOR"] = "PROCTOR"


class ExamStaffResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    exam_id: str
    user_id: str
    role: str
    assigned_at: datetime
    full_name: str | None = None
    email: str | None = None


class ActiveSessionSummary(BaseModel):
    id: str
    status: SessionStatus
    attempt_number: int | None = None
    server_deadline: datetime | None
    started_at: datetime | None


class AssignmentSummaryResponse(BaseModel):
    """Назначение студента (GET /me/assignments); вопросов здесь нет."""

    id: str
    exam: StudentExamResponse
    attempts_used: int
    active_session: ActiveSessionSummary | None
    # Последняя завершённая попытка (COMPLETED/TERMINATED); баллы — по видимости результатов.
    last_session: LastSessionSummary | None = None
    can_start: bool
    # Почему нельзя начать: SESSION_OPEN | NO_ATTEMPTS_LEFT | NOT_STARTED | WINDOW_CLOSED.
    start_blocked_reason: str | None = None
    # Приспособление: дополнительное время к длительности (минуты).
    extra_time_minutes: int = 0
    server_time: datetime


class SessionCreateRequest(BaseModel):
    assignment_id: str = Field(min_length=1, max_length=36)


class SessionResponse(BaseModel):
    processing_profile: str | None = None
    policy_version: str | None = None
    config_hash: str | None = None

    model_config = ConfigDict(from_attributes=True)

    id: str
    exam_id: str
    assignment_id: str
    student_id: str
    attempt_number: int
    status: SessionStatus
    server_deadline: datetime | None
    started_at: datetime | None
    submitted_at: datetime | None
    score_earned: float | None
    score_possible: float | None
    grading_status: str | None
    # Эпизоды попытки ещё проверяет проктор; на показ балла не влияет (app.score_release).
    awaiting_proctor_review: bool = False
    created_at: datetime


class SessionMonitorRow(BaseModel):
    id: str
    student_id: str
    student_name: str
    attempt_number: int
    status: SessionStatus
    started_at: datetime | None
    server_deadline: datetime | None
    submitted_at: datetime | None
    last_heartbeat_at: datetime | None
    # None — риск ещё не рассчитывался (нет событий), а не «нулевой риск».
    risk_score: float | None
    risk_profile: str | None
    # Открытые инциденты на review (без технических), технические и эскалированные.
    open_incidents: int
    technical_incidents: int = 0
    escalated_incidents: int = 0
    grading_status: str | None
    # Последнее состояние устройств из heartbeat: camera, microphone, screen, ai, ...
    sensors: dict[str, Any] | None = None
    sensor_updated_at: datetime | None = None
    # NONE | CAPTURED | VERIFIED | REJECTED — итог проверки личности в любом профиле.
    identity_status: str | None = None
    # Кто подтвердил личность и когда (app.identity_sources); без биометрии.
    identity_source: str | None = None
    identity_verified_at: datetime | None = None
    # HYBRID_IDENTITY: сверка на устройстве прервалась, сотруднику нужно сверить документ.
    identity_recheck_needed: bool = False
    # Текст сотрудника или код сервера: OFFLINE_POLICY | WINDOW_CLOSED.
    termination_reason: str | None = None
    # Режим из снимка политики сессии (ТЗ §5); RECORDED_REVIEW — без живого наблюдения,
    # инциденты рассматриваются после завершения попытки.
    proctoring_mode: Literal["MANUAL", "HYBRID", "FULL_AI", "RECORDED_REVIEW"] = "HYBRID"
    # Замороженный профиль обработки попытки: при LOCAL_ONLY личность подтверждается очно.
    processing_profile: str = "SERVER_ASSISTED"
    # Учебные группы студента (мониторинг показывает участников по группам).
    groups: list[UserGroupRef] = Field(default_factory=list)
    # Прогресс попытки: вопросов с ответом и всего вопросов (None — попытка не начата).
    answered_count: int = 0
    question_count: int | None = None
    # Последнее событие прокторинга попытки (подпись плитки монитора).
    last_event_type: str | None = None
    last_event_at: datetime | None = None


class AnswerAutosaveRequest(BaseModel):
    """Автосохранение: форма ``value`` проверяется по типу вопроса (422 ANSWER_INVALID),
    ``null`` — ответ очищен."""

    question_id: str = Field(min_length=1, max_length=36)
    value: Any
    expected_version: int = Field(ge=0)
    idempotency_key: str = Field(min_length=8, max_length=64)
    client_timestamp: datetime | None = None

    @model_validator(mode="after")
    def validate_size(self) -> "AnswerAutosaveRequest":
        ensure_json_size(self.value, get_settings().answer_value_max_bytes, "value")
        return self


class AnswerResponse(BaseModel):
    question_id: str
    value: Any
    version: int
    server_timestamp: datetime


class SessionDetailResponse(SessionResponse):
    """GET /sessions/{id}: только вопросы попытки, серверный порядок, баллы по видимости."""

    exam: DeliveryExamResponse
    answers: list[AnswerResponse]
    server_time: datetime
    proctoring: ProctoringBlockResponse
    extra_time_minutes: int = 0


class ManualGradeRequest(BaseModel):
    awarded_points: float = Field(ge=0, le=10000)
    # Комментарий проверяющего; поле не передано — прежний комментарий сохраняется,
    # null или пустая строка — комментарий удаляется.
    comment: str | None = Field(default=None, max_length=5000)


class ManualGradeResponse(BaseModel):
    session_id: str
    question_id: str
    awarded_points: float
    grading_status: str
    comment: str | None = None
    is_correct: bool | None = None
    score_earned: float | None = None
    score_possible: float | None = None


class ConsentRequest(BaseModel):
    accepted: bool
    policy_version: str = Field(min_length=1, max_length=64)


class SystemCheckRequest(BaseModel):
    camera: bool
    microphone: bool
    screen_share: bool
    browser_supported: bool
    network_ok: bool
    performance_ok: bool
    details: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_size(self) -> "SystemCheckRequest":
        ensure_json_size(self.details, DETAILS_MAX_BYTES, "details")
        return self


class LifecycleResponse(BaseModel):
    status: SessionStatus
    server_time: datetime
    server_deadline: datetime | None
    # Замороженная политика обработки попытки: клиент сверяет её при старте и восстановлении.
    processing_profile: str | None = None
    policy_version: str | None = None
    config_hash: str | None = None
    # Только ответ на снимок проверки личности: MATCH (подтверждено сравнением с эталоном),
    # MISMATCH (не совпало — переснять или ждать решения проверяющего), MANUAL_REVIEW
    # (эталона нет или сравнение недоступно — решает человек).
    identity_decision: Literal["MATCH", "MISMATCH", "MANUAL_REVIEW"] | None = None


class IdentityCheckResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    session_id: str
    method: str
    status: str
    media_type: str
    sha256: str
    size_bytes: int
    created_at: datetime
    reviewed_by: str | None
    reviewed_at: datetime | None
    # Снимок удалён по retention: решение сохраняется, повторная проверка невозможна.
    deleted_at: datetime | None = None
    # Локальные проверки клиента (liveness, quality, faces, model_version) и решение.
    details: dict[str, Any] | None = None
    review_rationale: str | None = None


class IdentityCheckReviewRequest(BaseModel):
    decision: Literal["VERIFIED", "REJECTED"]
    rationale: str = Field(min_length=3, max_length=2000)


class ProctoringEventInput(BaseModel):
    sequence_number: int = Field(gt=0)
    event_type: str = Field(min_length=1, max_length=64)
    source: Literal["browser", "sensor", "client_ai"]
    started_at: datetime
    ended_at: datetime | None = None
    confidence: float | None = Field(default=None, ge=0, le=1)
    quality_score: float | None = Field(default=None, ge=0, le=1)
    # Серьёзность определяет сервер по типу события; клиентское значение игнорируется.
    severity: Literal["low", "medium", "high", "technical"] | None = None
    model_version: str | None = Field(default=None, max_length=100)
    payload: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_event(self) -> "ProctoringEventInput":
        ensure_json_size(self.payload, EVENT_PAYLOAD_MAX_BYTES, "payload")
        if self.ended_at is not None and self.ended_at < self.started_at:
            raise ValueError("ended_at must not precede started_at")
        # Колонки DECIMAL(5,4): больше 4 знаков MySQL усекает с предупреждением.
        if self.confidence is not None:
            self.confidence = round(self.confidence, 4)
        if self.quality_score is not None:
            self.quality_score = round(self.quality_score, 4)
        return self


class LocalEventInput(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")

    client_id: str = Field(pattern=r"^evt-[1-9][0-9]{0,9}$", max_length=14)
    seq: int = Field(ge=1, le=2147483647)
    event_type: Literal[
        "FACE_MISSING",
        "MULTIPLE_FACES",
        "IDENTITY_MISMATCH",
        "HEAD_AWAY",
        "TAB_HIDDEN",
        "WINDOW_BLUR",
        "FULLSCREEN_EXIT",
        "SCREEN_SHARE_STOP",
        "SCREEN_TRACK_ENDED",
        "CAMERA_LOST",
        "MIC_LOST",
        "COPY_PASTE",
        "NETWORK_LOST",
        "IDENTITY_UNAVAILABLE",
        "PHONE_DETECTED",
        "BOOK_PAPER_DETECTED",
        "VOICE_ACTIVITY",
        "MULTIPLE_SPEAKERS",
    ]
    offset_ms: int = Field(ge=0, le=604800000)
    duration_ms: int = Field(ge=0, le=86400000)
    model_version: Literal["browser-1", "face-1", "identity-1", "obj-1", "audio-1"]
    # The closed schema is shared by LOCAL_ONLY (local-1) and HYBRID_IDENTITY (hybrid-1); the
    # server compares the value with the attempt's frozen version.
    policy_version: Literal["local-1", "hybrid-1"]

    @model_validator(mode="after")
    def check_client_id(self) -> "LocalEventInput":
        if self.client_id != f"evt-{self.seq}":
            raise ValueError("client_id must identify the submitted sequence")
        versions = MODEL_VERSIONS_BY_POLICY[self.policy_version]
        if versions.get(self.event_type) != self.model_version:
            raise ValueError("model_version does not belong to this event type")
        return self


class EventBatchRequest(BaseModel):
    events: list[ProctoringEventInput] = Field(min_length=1, max_length=200)


class EventBatchResponse(BaseModel):
    accepted: int
    last_confirmed_sequence: int
    # sequence_number → серверный id: клиент может ссылаться на события в evidence.
    event_ids: dict[str, str] = Field(default_factory=dict)
    # Серверное время ответа: клиент пересчитывает смещение часов для меток событий.
    server_time: datetime | None = None


class SessionRiskResponse(BaseModel):
    session_id: str
    score: float
    academic_raw: float
    profile: str
    rule_version: str
    factors: list[dict[str, Any]]
    technical_events: list[str]
    updated_at: datetime


class EvidenceCreateRequest(BaseModel):
    idempotency_key: str = Field(min_length=8, max_length=64)
    media_type: Literal["video/webm", "video/mp4", "audio/webm", "audio/mp4"]
    codec: str = Field(min_length=2, max_length=50)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    size_bytes: int = Field(gt=0)
    duration_ms: int = Field(gt=0, le=60_000)
    started_at: datetime
    ended_at: datetime
    # Серверные id событий или клиентские sequence number (числовые строки) этой сессии.
    trigger_event_ids: list[str] = Field(min_length=1, max_length=100)

    @model_validator(mode="after")
    def validate_interval(self) -> "EvidenceCreateRequest":
        if self.ended_at <= self.started_at:
            raise ValueError("ended_at must be later than started_at")
        return self


class RecordingSegmentCreateRequest(BaseModel):
    """Фрагмент полной записи попытки (POST /sessions/{id}/recording)."""

    idempotency_key: str = Field(min_length=8, max_length=64)
    media_type: Literal["video/webm", "video/mp4"]
    codec: str = Field(min_length=2, max_length=50)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    size_bytes: int = Field(gt=0)
    duration_ms: int = Field(gt=0, le=180_000)
    started_at: datetime
    ended_at: datetime
    segment_index: int = Field(ge=0, le=100_000)

    @model_validator(mode="after")
    def validate_interval(self) -> "RecordingSegmentCreateRequest":
        if self.ended_at <= self.started_at:
            raise ValueError("ended_at must be later than started_at")
        return self


class EvidenceResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: str
    session_id: str
    status: str
    media_type: str
    codec: str
    sha256: str
    size_bytes: int
    duration_ms: int
    started_at: datetime
    ended_at: datetime
    trigger_event_ids: list[str]
    uploaded_at: datetime | None
    expires_at: datetime
    kind: str = "CLIP"
    segment_index: int | None = None


class EvidenceDownloadResponse(BaseModel):
    url: str
    expires_at: datetime


class IncidentEventResponse(BaseModel):
    id: str
    event_type: str
    severity: str
    started_at: datetime
    ended_at: datetime | None
    confidence: float | None
    quality_score: float | None
    model_version: str | None = None
    sequence_number: int | None = None
    source: str | None = None
    payload: dict[str, Any] | None = None


class IncidentResponse(BaseModel):
    id: str
    session_id: str
    status: str
    severity: str
    # Англоязычный запасной заголовок; UI локализует по primary_event_type.
    title: str
    started_at: datetime
    ended_at: datetime
    event_count: int
    events: list[IncidentEventResponse]
    created_at: datetime
    updated_at: datetime
    # Тип самого серьёзного события инцидента (PROCTOR_MANUAL для ручных).
    primary_event_type: str | None = None
    # AUTO | MANUAL | TECHNICAL (технические не подтверждаются как нарушение).
    kind: str = "AUTO"
    # Можно ли сейчас вынести решение review (NEEDS_REVIEW/INCONCLUSIVE, не TECHNICAL).
    reviewable: bool = False
    created_by: str | None = None
    escalated_to: str | None = None
    escalated_at: datetime | None = None
    escalation_note: str | None = None
    student_id: str | None = None
    student_name: str | None = None
    exam_id: str | None = None
    exam_title: str | None = None


class IncidentReviewRequest(BaseModel):
    decision: Literal["CONFIRMED", "REJECTED", "INCONCLUSIVE"]
    rationale: str = Field(min_length=10, max_length=5000)
    idempotency_key: str = Field(min_length=8, max_length=64)


class StudentIncidentResponse(BaseModel):
    """Инцидент глазами студента после завершения сессии: без AI-метрик и событий."""

    id: str
    title: str
    severity: str
    status: str
    started_at: datetime
    ended_at: datetime
    event_count: int
    primary_event_type: str | None = None
    # Апелляция студента и решение комиссии (UPHELD/OVERTURNED) с обоснованием.
    appeal_id: str | None = None
    appeal_status: str | None = None
    appeal_rationale: str | None = None
    resolution_rationale: str | None = None
    resolved_at: datetime | None = None
    # CONFIRMED без апелляции: до какого момента её можно подать (= срок хранения записи).
    appeal_until: datetime | None = None
    # Профиль попытки: в LOCAL_ONLY и HYBRID_IDENTITY видео нет по политике, а не потому, что оно
    # пропало. Для них же студент видит, почему и когда эпизод подтвердили.
    processing_profile: str | None = None
    decision_rationale: str | None = None
    decided_at: datetime | None = None


class IncidentAppealRequest(BaseModel):
    rationale: str = Field(min_length=10, max_length=5000)


class IncidentResolveRequest(BaseModel):
    decision: Literal["UPHELD", "OVERTURNED"]
    rationale: str = Field(min_length=10, max_length=5000)
    idempotency_key: str | None = Field(default=None, min_length=8, max_length=64)


class IncidentReviewResponse(BaseModel):
    incident_id: str
    status: str
    decision: str
    reviewer_id: str
    rationale: str
    created_at: datetime


class PolicyCreateRequest(BaseModel):
    name: str = Field(min_length=2, max_length=255)
    mode: Literal["MANUAL", "HYBRID", "FULL_AI", "RECORDED_REVIEW"] = "HYBRID"
    risk_profile: Literal["LOW", "BALANCED", "STRICT", "CUSTOM"] = "BALANCED"
    settings: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_size(self) -> "PolicyCreateRequest":
        ensure_json_size(self.settings, DETAILS_MAX_BYTES, "settings")
        return self


class RiskDefaultsResponse(BaseModel):
    rule_version: str
    weights: dict[str, float]


class PolicyResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: str
    name: str
    version: int
    mode: str
    risk_profile: str
    settings_json: dict[str, Any]
    is_active: bool
    created_by: str
    created_at: datetime


class SessionReportResponse(BaseModel):
    session_id: str
    exam_id: str
    student_id: str
    status: str
    started_at: datetime | None
    submitted_at: datetime | None
    score_earned: float | None
    score_possible: float | None
    # None — оценки риска ещё нет (нет событий), а не «нулевой риск».
    risk_score: float | None
    risk_profile: str | None
    incident_counts: dict[str, int]
    evidence_count: int
    human_review_required: bool = True
    student_name: str | None = None
    student_email: str | None = None
    exam_title: str | None = None
    attempt_number: int | None = None
    grading_status: str | None = None
    # ТЗ §12: итог, источник и время проверки личности; причина принудительного завершения.
    identity_status: str | None = None
    identity_source: str | None = None
    identity_verified_at: datetime | None = None
    termination_reason: str | None = None
    terminated_by_name: str | None = None


# SSRF. Всегда запрещены: loopback, link-local, служебные адреса метаданных облаков,
# неканонические числовые хосты (0x7f.1, 2130706433) и учётные данные в URL. Частные сети
# (10/8, 172.16/12, 192.168/16, fc00::/7, 100.64/10) и внутренние зоны (.local, .corp, …)
# допустимы только при INTEGRATION_ALLOW_PRIVATE_NETWORKS (on-premise LDAP/Platonus).
# Однословные имена (mysql, redis, minio — сервисы самой платформы) запрещены всегда.
LOOPBACK_HOSTNAMES = frozenset({"localhost", "localhost.localdomain", "ip6-localhost"})
METADATA_HOSTNAMES = frozenset(
    {
        "metadata",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
        "instance-data.ec2.internal",
    }
)
METADATA_ADDRESSES = frozenset(
    ipaddress.ip_address(item)
    for item in (
        "169.254.169.254",
        "169.254.170.2",
        "169.254.170.23",
        "100.100.100.200",
        "192.0.0.192",
        "fd00:ec2::254",
    )
)
INTERNAL_SUFFIXES = (
    ".internal",
    ".local",
    ".localdomain",
    ".lan",
    ".intranet",
    ".corp",
    ".home.arpa",
)
SHARED_ADDRESS_SPACE = ipaddress.ip_network("100.64.0.0/10")
AddressKind = Literal["public", "private", "blocked"]


@functools.lru_cache(maxsize=8)
def _parse_networks(value: str) -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    items = [item.strip() for item in value.split(",") if item.strip()]
    return tuple(ipaddress.ip_network(item, strict=False) for item in items)


def platform_networks() -> tuple[ipaddress.IPv4Network | ipaddress.IPv6Network, ...]:
    """Сети самой платформы (INTEGRATION_BLOCKED_NETWORKS) — запрещены всегда."""
    return _parse_networks(get_settings().integration_blocked_networks)


def classify_ip_address(address: ipaddress.IPv4Address | ipaddress.IPv6Address) -> AddressKind:
    """public — маршрутизируемый адрес; private — частная сеть; blocked — запрещён всегда."""
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    if address in METADATA_ADDRESSES:
        return "blocked"
    if any(address.version == net.version and address in net for net in platform_networks()):
        return "blocked"
    if (
        address.is_loopback
        or address.is_link_local
        or address.is_unspecified
        or address.is_multicast
        or address.is_reserved
    ):
        return "blocked"
    if address.is_private or address in SHARED_ADDRESS_SPACE or not address.is_global:
        return "private"
    return "public"


def _numeric_host(host: str) -> bool:
    """Хост, который resolver трактует как IPv4 в нестандартной записи (0x7f.1, 017700000001)."""
    try:
        socket.inet_aton(host)
    except OSError:
        return False
    return True


def validate_public_endpoint(
    endpoint: str, *, allowed_schemes: set[str], allow_private: bool | None = None
) -> str:
    """Отклоняет адреса, ведущие внутрь инфраструктуры платформы (SSRF), при сохранении.

    Имена хостов резолвятся только в момент подключения: адаптеры обязаны повторно
    проверить адрес через ``app.integrations_api.ensure_endpoint_allowed_at_connect``
    (защита от DNS rebinding).
    """
    parsed = urlsplit(endpoint.strip())
    if parsed.scheme.lower() not in allowed_schemes:
        raise ValueError(f"Endpoint scheme must be one of {sorted(allowed_schemes)}")
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        raise ValueError("Credentials in endpoint URL are not allowed")
    try:
        parsed.port  # noqa: B018 - проверка корректности порта
    except ValueError as exc:
        raise ValueError("Endpoint port is invalid") from exc
    host = (parsed.hostname or "").lower().rstrip(".")
    if not host:
        raise ValueError("Endpoint must contain a host")
    if allow_private is None:
        allow_private = get_settings().integration_allow_private_networks
    if host in LOOPBACK_HOSTNAMES or host.endswith(".localhost") or host in METADATA_HOSTNAMES:
        raise ValueError("Endpoint host is not allowed")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    if address is None:
        if _numeric_host(host):
            raise ValueError("Endpoint host must be a canonical IP address or a domain name")
        if "." not in host:
            raise ValueError("Endpoint host must be a fully qualified domain name")
        if host.endswith(INTERNAL_SUFFIXES) and not allow_private:
            raise ValueError("Internal host names are not allowed")
        return endpoint.strip()
    kind = classify_ip_address(address)
    if kind == "blocked" or (kind == "private" and not allow_private):
        raise ValueError("Endpoint address is not allowed")
    return endpoint.strip()


class IntegrationConnectionCreate(BaseModel):
    provider: Literal["PLATONUS", "MOODLE", "LDAP", "OIDC", "SAML2"]
    name: str = Field(min_length=2, max_length=255)
    endpoint: str = Field(min_length=8, max_length=1000)
    config: dict[str, Any] = Field(default_factory=dict)
    secret: str | None = Field(default=None, min_length=8, max_length=10000)

    @model_validator(mode="after")
    def secure_transport(self) -> "IntegrationConnectionCreate":
        schemes = {"ldaps"} if self.provider == "LDAP" else {"https"}
        validate_public_endpoint(self.endpoint, allowed_schemes=schemes)
        ensure_json_size(self.config, INTEGRATION_CONFIG_MAX_BYTES, "config")
        return self


class IntegrationConnectionResponse(BaseModel):
    id: str
    provider: str
    name: str
    endpoint: str
    config: dict[str, Any]
    has_secret: bool
    is_active: bool
    created_at: datetime


class ExternalEntityInput(BaseModel):
    entity_type: Literal["STUDENT", "GROUP", "COURSE", "EXAM", "RESULT"]
    external_id: str = Field(min_length=1, max_length=255)
    payload: dict[str, Any]

    @model_validator(mode="after")
    def validate_size(self) -> "ExternalEntityInput":
        ensure_json_size(self.payload, DETAILS_MAX_BYTES, "payload")
        return self


class IntegrationSyncRequest(BaseModel):
    connection_id: str
    idempotency_key: str = Field(min_length=8, max_length=64)
    entities: list[ExternalEntityInput] = Field(min_length=1, max_length=5000)


class IntegrationSyncResponse(BaseModel):
    job_id: str
    status: str
    created: int
    updated: int
    unchanged: int


class SessionSyncStateResponse(BaseModel):
    status: SessionStatus
    server_time: datetime
    server_deadline: datetime | None
    # Старт попытки: клиент LOCAL_ONLY считает от него смещение события (offset_ms).
    started_at: datetime | None = None
    processing_profile: str | None = None
    policy_version: str | None = None
    config_hash: str | None = None
    last_confirmed_event_sequence: int
    answer_versions: dict[str, int]
