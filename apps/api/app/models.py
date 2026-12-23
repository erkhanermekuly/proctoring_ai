import uuid
from datetime import datetime
from enum import StrEnum
from typing import Any

from sqlalchemy import (
    JSON,
    Boolean,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects import mysql
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship

from app.timeutils import UTCDateTime, utc_now

__all__ = ["utc_now"]


def uuid_str() -> str:
    return str(uuid.uuid4())


def binary_string(length: int) -> String:
    """Строка с регистрозависимым сравнением в MySQL (utf8mb4_bin).

    Колонки по умолчанию используют utf8mb4_unicode_ci: ключи идемпотентности, внешние
    идентификаторы и object key, отличающиеся регистром, считались бы одинаковыми.
    """
    return String(length).with_variant(mysql.VARCHAR(length, collation="utf8mb4_bin"), "mysql")


class Base(DeclarativeBase):
    pass


class UserStatus(StrEnum):
    ACTIVE = "ACTIVE"
    DISABLED = "DISABLED"


class QuestionType(StrEnum):
    SINGLE_CHOICE = "SINGLE_CHOICE"
    MULTIPLE_CHOICE = "MULTIPLE_CHOICE"
    TRUE_FALSE = "TRUE_FALSE"
    SHORT_TEXT = "SHORT_TEXT"
    ESSAY = "ESSAY"
    NUMERIC = "NUMERIC"
    MATCHING = "MATCHING"
    ORDERING = "ORDERING"
    FILL_IN_THE_BLANK = "FILL_IN_THE_BLANK"
    IMAGE_FILE = "IMAGE_FILE"


class ExamStatus(StrEnum):
    DRAFT = "DRAFT"
    PUBLISHED = "PUBLISHED"
    ARCHIVED = "ARCHIVED"


class SessionStatus(StrEnum):
    CREATED = "CREATED"
    SYSTEM_CHECK = "SYSTEM_CHECK"
    IDENTITY_CHECK = "IDENTITY_CHECK"
    READY = "READY"
    IN_PROGRESS = "IN_PROGRESS"
    TEMP_OFFLINE = "TEMP_OFFLINE"
    SUBMITTING = "SUBMITTING"
    COMPLETED = "COMPLETED"
    TERMINATED = "TERMINATED"


# Статусы, в которых сессия принимает ответы, события и evidence.
ACTIVE_SESSION_STATUSES = frozenset({SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE})
# Статусы незавершённой попытки: пока такая есть, новую открыть нельзя.
OPEN_SESSION_STATUSES = frozenset(
    {
        SessionStatus.CREATED,
        SessionStatus.SYSTEM_CHECK,
        SessionStatus.IDENTITY_CHECK,
        SessionStatus.READY,
        SessionStatus.IN_PROGRESS,
        SessionStatus.TEMP_OFFLINE,
        SessionStatus.SUBMITTING,
    }
)


class GradingStatus(StrEnum):
    PENDING_MANUAL = "PENDING_MANUAL"
    GRADED = "GRADED"


class Severity(StrEnum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    TECHNICAL = "technical"


class IncidentStatus(StrEnum):
    NEW = "NEW"
    AUTO_GROUPED = "AUTO_GROUPED"
    NEEDS_REVIEW = "NEEDS_REVIEW"
    CONFIRMED = "CONFIRMED"
    REJECTED = "REJECTED"
    INCONCLUSIVE = "INCONCLUSIVE"
    APPEALED = "APPEALED"
    RESOLVED = "RESOLVED"


OPEN_INCIDENT_STATUSES = frozenset(
    {IncidentStatus.NEW, IncidentStatus.AUTO_GROUPED, IncidentStatus.NEEDS_REVIEW}
)


class EvidenceStatus(StrEnum):
    PENDING = "PENDING"
    AVAILABLE = "AVAILABLE"
    DELETED = "DELETED"


class IdentityCheckStatus(StrEnum):
    # PENDING: строка создана, загрузка снимка ещё не подтверждена (чистится retention).
    PENDING = "PENDING"
    CAPTURED = "CAPTURED"
    VERIFIED = "VERIFIED"
    REJECTED = "REJECTED"


class FaceReferenceStatus(StrEnum):
    # PENDING: строка создана, загрузка фото ещё не подтверждена (как у IdentityCheck).
    PENDING = "PENDING"
    ACTIVE = "ACTIVE"
    REVOKED = "REVOKED"


class DeviceEnrollmentStatus(StrEnum):
    # PENDING: устройство зарегистрировано студентом, сотрудник ещё не подтвердил личность очно.
    PENDING = "PENDING"
    CONFIRMED = "CONFIRMED"
    REVOKED = "REVOKED"


class ExamStaffRole(StrEnum):
    TEACHER = "TEACHER"
    PROCTOR = "PROCTOR"


class ResultsVisibility(StrEnum):
    HIDDEN = "HIDDEN"
    AFTER_GRADING = "AFTER_GRADING"
    IMMEDIATE = "IMMEDIATE"


class MediaKind(StrEnum):
    QUESTION_ATTACHMENT = "QUESTION_ATTACHMENT"
    ANSWER_FILE = "ANSWER_FILE"


class MediaStatus(StrEnum):
    AVAILABLE = "AVAILABLE"
    DELETED = "DELETED"


class IncidentKind(StrEnum):
    AUTO = "AUTO"
    MANUAL = "MANUAL"
    TECHNICAL = "TECHNICAL"


class AppealStatus(StrEnum):
    OPEN = "OPEN"
    UPHELD = "UPHELD"
    OVERTURNED = "OVERTURNED"


class SyncJobStatus(StrEnum):
    RUNNING = "RUNNING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"


class RiskProfile(StrEnum):
    LOW = "LOW"
    BALANCED = "BALANCED"
    STRICT = "STRICT"
    CUSTOM = "CUSTOM"


class Organization(Base):
    __tablename__ = "organizations"
    controls: Mapped[dict | None] = mapped_column(JSON)
    controls_revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    follow_up: Mapped[bool] = mapped_column(Boolean, default=True, server_default="1")

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    name: Mapped[str] = mapped_column(String(255))
    slug: Mapped[str] = mapped_column(String(100), unique=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class User(Base):
    __tablename__ = "users"
    __table_args__ = (UniqueConstraint("organization_id", "email", name="uq_users_org_email"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    email: Mapped[str] = mapped_column(String(320))
    full_name: Mapped[str] = mapped_column(String(255))
    password_hash: Mapped[str] = mapped_column(String(512))
    status: Mapped[str] = mapped_column(String(20), default=UserStatus.ACTIVE)
    token_version: Mapped[int] = mapped_column(default=0)
    must_change_password: Mapped[bool] = mapped_column(Boolean, default=False)
    # До какого момента действует выданный временный пароль (NULL — бессрочно или не выдан).
    temporary_password_expires_at: Mapped[datetime | None] = mapped_column(
        UTCDateTime, nullable=True
    )
    password_changed_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    last_login_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    # TOTP: секрет хранится зашифрованным (app.integration_secrets), коды восстановления —
    # только SHA-256 хеши одноразовых кодов.
    mfa_secret_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    mfa_enabled_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    mfa_recovery_codes: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    # Эталон лица (FaceReference) сохранён: дешёвая проверка «настройка завершена» в каждом
    # запросе без JOIN; сам эталон — в face_references.
    face_enrolled_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now, onupdate=utc_now)
    roles: Mapped[list["Role"]] = relationship(secondary="user_roles", lazy="selectin")


class Role(Base):
    __tablename__ = "roles"
    __table_args__ = (UniqueConstraint("organization_id", "code", name="uq_roles_org_code"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    code: Mapped[str] = mapped_column(String(64))
    name: Mapped[str] = mapped_column(String(100))
    is_system: Mapped[bool] = mapped_column(Boolean, default=False)
    permissions: Mapped[list["Permission"]] = relationship(
        secondary="role_permissions", lazy="selectin"
    )


class Permission(Base):
    __tablename__ = "permissions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    code: Mapped[str] = mapped_column(String(100), unique=True)
    description: Mapped[str] = mapped_column(String(255))


class UserRole(Base):
    __tablename__ = "user_roles"

    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), primary_key=True)
    role_id: Mapped[str] = mapped_column(ForeignKey("roles.id"), primary_key=True)
    assigned_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    assigned_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class RolePermission(Base):
    __tablename__ = "role_permissions"

    role_id: Mapped[str] = mapped_column(ForeignKey("roles.id"), primary_key=True)
    permission_id: Mapped[str] = mapped_column(ForeignKey("permissions.id"), primary_key=True)


class Group(Base):
    """Учебная группа/подразделение: назначение экзаменов и импорт из Platonus/CSV."""

    __tablename__ = "groups"
    __table_args__ = (UniqueConstraint("organization_id", "name", name="uq_groups_org_name"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    name: Mapped[str] = mapped_column(String(255))
    code: Mapped[str | None] = mapped_column(String(64), nullable=True)
    external_id: Mapped[str | None] = mapped_column(binary_string(255), nullable=True)
    # Преподаватель, создавший группу (groups.manage.own): он управляет только своими группами.
    # NULL — группа администрации (создана администратором, импортом или интеграцией).
    owner_id: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True, index=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class UserGroup(Base):
    __tablename__ = "user_groups"

    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), primary_key=True)
    group_id: Mapped[str] = mapped_column(ForeignKey("groups.id"), primary_key=True, index=True)
    added_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class RefreshToken(Base):
    __tablename__ = "refresh_tokens"
    __table_args__ = (
        Index("ix_refresh_tokens_family", "family_id"),
        Index("ix_refresh_tokens_expires", "expires_at"),
        UniqueConstraint("token_hash", name="uq_refresh_token_hash"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    family_id: Mapped[str] = mapped_column(String(36))
    token_hash: Mapped[str] = mapped_column(String(64))
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    used_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    replaced_by_id: Mapped[str | None] = mapped_column(String(36), nullable=True)


class AuditLog(Base):
    __tablename__ = "audit_logs"
    __table_args__ = (
        Index("ix_audit_org_created", "organization_id", "created_at"),
        Index("ix_audit_object", "object_type", "object_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str | None] = mapped_column(
        ForeignKey("organizations.id"), nullable=True
    )
    actor_id: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    action: Mapped[str] = mapped_column(String(100))
    object_type: Mapped[str] = mapped_column(String(100))
    object_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    old_values: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    new_values: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    ip_address: Mapped[str | None] = mapped_column(String(45), nullable=True)
    device_metadata: Mapped[str | None] = mapped_column(Text, nullable=True)
    correlation_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class QuestionBank(Base):
    __tablename__ = "question_banks"
    __table_args__ = (
        # Имя уникально у автора: чужие банки преподаватель не видит, а личный банк
        # «Вопросы экзаменов» с одним и тем же именем есть у каждого.
        UniqueConstraint(
            "organization_id", "created_by", "name", name="uq_question_banks_author_name"
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    name: Mapped[str] = mapped_column(String(255))
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class Question(Base):
    __tablename__ = "questions"
    __table_args__ = (Index("ix_questions_bank_type", "bank_id", "question_type"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    bank_id: Mapped[str] = mapped_column(ForeignKey("question_banks.id"), index=True)
    question_type: Mapped[str] = mapped_column(String(40))
    prompt: Mapped[str] = mapped_column(Text)
    content_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    correct_answer_json: Mapped[Any | None] = mapped_column(JSON, nullable=True)
    points: Mapped[float] = mapped_column(Numeric(8, 2), default=1)
    difficulty: Mapped[str | None] = mapped_column(String(32), nullable=True)
    tags_json: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    updated_at: Mapped[datetime | None] = mapped_column(
        UTCDateTime, nullable=True, onupdate=utc_now
    )
    options: Mapped[list["AnswerOption"]] = relationship(
        lazy="selectin", order_by="AnswerOption.position"
    )


class AnswerOption(Base):
    __tablename__ = "answer_options"
    __table_args__ = (UniqueConstraint("question_id", "position", name="uq_options_position"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    question_id: Mapped[str] = mapped_column(ForeignKey("questions.id"), index=True)
    text: Mapped[str] = mapped_column(Text)
    position: Mapped[int] = mapped_column(Integer)


class QuestionGenerationStatus(StrEnum):
    PENDING = "PENDING"
    RUNNING = "RUNNING"
    DONE = "DONE"
    FAILED = "FAILED"


class QuestionGenerationJob(Base):
    """Задание ИИ-генерации вопросов в банк по теме (выполняет app/question_generation.py)."""

    __tablename__ = "question_generation_jobs"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    bank_id: Mapped[str] = mapped_column(ForeignKey("question_banks.id"), index=True)
    topic: Mapped[str] = mapped_column(String(500))
    language: Mapped[str] = mapped_column(String(8), default="ru")
    requested: Mapped[int] = mapped_column(Integer)
    created_count: Mapped[int] = mapped_column(Integer, default=0)
    status: Mapped[str] = mapped_column(
        String(16), default=QuestionGenerationStatus.PENDING, index=True
    )
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Созданные заданием вопросы по порядку: экзамен без предмета добавляет их к себе по мере
    # готовности (шаг «Основное» мастера), не перечитывая банк.
    question_ids_json: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now, onupdate=utc_now)
    finished_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class Exam(Base):
    __tablename__ = "exams"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    title: Mapped[str] = mapped_column(String(255))
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[str] = mapped_column(String(20), default=ExamStatus.DRAFT)
    starts_at: Mapped[datetime] = mapped_column(UTCDateTime)
    ends_at: Mapped[datetime] = mapped_column(UTCDateTime)
    duration_minutes: Mapped[int] = mapped_column(Integer)
    max_attempts: Mapped[int] = mapped_column(Integer, default=1)
    randomize_questions: Mapped[bool] = mapped_column(Boolean, default=False)
    randomize_options: Mapped[bool] = mapped_column(Boolean, default=False)
    consent_version: Mapped[str] = mapped_column(String(64), default="1.0")
    requires_camera: Mapped[bool] = mapped_column(Boolean, default=True)
    requires_microphone: Mapped[bool] = mapped_column(Boolean, default=True)
    requires_screen_share: Mapped[bool] = mapped_column(Boolean, default=False)
    requires_identity_check: Mapped[bool] = mapped_column(Boolean, default=True)
    # Правила для студента: разрешённые материалы (показываются перед началом).
    allowed_materials: Mapped[str | None] = mapped_column(Text, nullable=True)
    # По умолчанию балл виден сразу после сдачи (ТЗ §7: по политике преподавателя).
    results_visibility: Mapped[str] = mapped_column(String(20), default=ResultsVisibility.IMMEDIATE)
    # Версия политики прокторинга для экзамена; NULL — активная политика организации.
    policy_id: Mapped[str | None] = mapped_column(
        ForeignKey("proctoring_policies.id"), nullable=True
    )
    # Правила прокторинга самого экзамена (session_rules.ExamProctoringRules): режим, профиль
    # риска, детекторы, браузер, потеря связи; NULL — действует политика.
    proctoring_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    # Случайная выборка: сколько вопросов получает каждая попытка (NULL — все).
    questions_per_attempt: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # Экзамен «по предмету»: все активные вопросы банка входят в экзамен автоматически
    # (app/exam_bank_sync.py), каждой попытке — случайные questions_per_attempt из них.
    question_bank_id: Mapped[str | None] = mapped_column(
        ForeignKey("question_banks.id"), nullable=True, index=True
    )
    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now, onupdate=utc_now)
    questions: Mapped[list[Question]] = relationship(
        secondary="exam_questions", lazy="selectin", order_by="ExamQuestion.position"
    )


class ExamStaff(Base):
    """Сотрудники экзамена: преподаватели и прокторы, которым открыт доступ к нему."""

    __tablename__ = "exam_staff"

    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id"), primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), primary_key=True, index=True)
    role: Mapped[str] = mapped_column(String(16), default=ExamStaffRole.PROCTOR)
    assigned_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    assigned_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class ExamQuestion(Base):
    __tablename__ = "exam_questions"

    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id"), primary_key=True)
    question_id: Mapped[str] = mapped_column(ForeignKey("questions.id"), primary_key=True)
    section_id: Mapped[str] = mapped_column(ForeignKey("exam_sections.id"))
    position: Mapped[int] = mapped_column(Integer)
    points_override: Mapped[float | None] = mapped_column(Numeric(8, 2), nullable=True)


class ExamSection(Base):
    __tablename__ = "exam_sections"
    __table_args__ = (UniqueConstraint("exam_id", "position", name="uq_exam_section_position"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id"), index=True)
    title: Mapped[str] = mapped_column(String(255))
    position: Mapped[int] = mapped_column(Integer)


class ExamAssignment(Base):
    __tablename__ = "exam_assignments"
    __table_args__ = (
        UniqueConstraint("exam_id", "student_id", name="uq_exam_assignments_student"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id"), index=True)
    student_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    assigned_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    assigned_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    # Приспособления (ТЗ §27): дополнительное время и отключённые детекторы.
    extra_time_minutes: Mapped[int] = mapped_column(Integer, default=0)
    accommodations_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    # Повторный доступ: попытки сверх exam.max_attempts и личный срок сверх exam.ends_at.
    extra_attempts: Mapped[int] = mapped_column(Integer, default=0)
    access_until: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class ExamGroupAssignment(Base):
    """Экзамен назначен группе: студенты, добавленные в группу позже, получают назначение
    автоматически (с теми же условиями). Срез участников хранится в exam_assignments."""

    __tablename__ = "exam_group_assignments"
    __table_args__ = (
        UniqueConstraint("exam_id", "group_id", name="uq_exam_group_assignments_group"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id"), index=True)
    group_id: Mapped[str] = mapped_column(ForeignKey("groups.id"), index=True)
    assigned_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    assigned_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    extra_time_minutes: Mapped[int] = mapped_column(Integer, default=0)
    accommodations_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)


class ExamSession(Base):
    __tablename__ = "exam_sessions"
    __table_args__ = (
        UniqueConstraint("assignment_id", "attempt_number", name="uq_session_attempt"),
        Index("ix_sessions_student_status", "student_id", "status"),
        Index("ix_sessions_org_status_deadline", "organization_id", "status", "server_deadline"),
        # Выборки worker'а: истёкшие дедлайны и пропавший heartbeat по статусу.
        Index("ix_sessions_status_deadline", "status", "server_deadline"),
        Index("ix_sessions_status_heartbeat", "status", "last_heartbeat_at"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id"), index=True)
    assignment_id: Mapped[str] = mapped_column(ForeignKey("exam_assignments.id"), index=True)
    student_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    attempt_number: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(24), default=SessionStatus.CREATED)
    server_deadline: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    submitted_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    score_earned: Mapped[float | None] = mapped_column(Numeric(10, 2), nullable=True)
    score_possible: Mapped[float | None] = mapped_column(Numeric(10, 2), nullable=True)
    grading_status: Mapped[str | None] = mapped_column(String(24), nullable=True)
    processing_profile: Mapped[str | None] = mapped_column(String(24), nullable=True)
    policy_version: Mapped[str | None] = mapped_column(String(32), nullable=True)
    config_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    policy_snapshot: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    # Случайная выборка вопросов попытки (NULL — все вопросы экзамена).
    selected_question_ids: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    # Последнее состояние устройств студента из heartbeat (камера, микрофон, экран, AI).
    sensor_status_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    sensor_updated_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    terminated_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    termination_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class StudentAnswer(Base):
    __tablename__ = "student_answers"

    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), primary_key=True)
    question_id: Mapped[str] = mapped_column(ForeignKey("questions.id"), primary_key=True)
    value_json: Mapped[Any] = mapped_column(JSON)
    version: Mapped[int] = mapped_column(Integer)
    server_timestamp: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    is_correct: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    awarded_points: Mapped[float | None] = mapped_column(Numeric(8, 2), nullable=True)
    requires_manual_grading: Mapped[bool] = mapped_column(Boolean, default=False)
    graded_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    graded_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    grader_comment: Mapped[str | None] = mapped_column(Text, nullable=True)


class AnswerRevision(Base):
    __tablename__ = "answer_revisions"
    __table_args__ = (
        UniqueConstraint("session_id", "idempotency_key", name="uq_answer_revision_idempotency"),
        UniqueConstraint("session_id", "question_id", "version", name="uq_answer_revision_version"),
        Index("ix_answer_revisions_session_time", "session_id", "server_timestamp"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"))
    question_id: Mapped[str] = mapped_column(ForeignKey("questions.id"))
    version: Mapped[int] = mapped_column(Integer)
    value_json: Mapped[Any] = mapped_column(JSON)
    idempotency_key: Mapped[str] = mapped_column(binary_string(64))
    client_timestamp: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    server_timestamp: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class SessionConsent(Base):
    __tablename__ = "session_consents"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), unique=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    policy_version: Mapped[str] = mapped_column(String(64))
    accepted_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class SystemCheck(Base):
    __tablename__ = "system_checks"
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    passed: Mapped[bool] = mapped_column(Boolean)
    results_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class IdentityCheck(Base):
    """Снимок для проверки личности. Файл лежит в закрытом хранилище, не в БД."""

    __tablename__ = "identity_checks"
    __table_args__ = (
        Index("ix_identity_checks_retention", "status", "expires_at"),
        Index("ix_identity_checks_deleted_expires", "deleted_at", "expires_at"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    method: Mapped[str] = mapped_column(String(32))
    status: Mapped[str] = mapped_column(String(20), default=IdentityCheckStatus.CAPTURED)
    object_key: Mapped[str] = mapped_column(binary_string(512), unique=True)
    media_type: Mapped[str] = mapped_column(String(100))
    sha256: Mapped[str] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(Integer)
    details_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    reviewed_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    reviewed_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime)
    deleted_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class DeviceEnrollment(Base):
    """Факт регистрации устройства для локальной сверки личности (профиль LOCAL_ONLY).

    Шаблон лица хранится только на устройстве студента и на сервер не передаётся. Здесь —
    привязка к устройству (открытый ключ; закрытый неизвлекаем и не покидает браузер) и
    сведения о том, кто и когда очно подтвердил регистрацию.
    """

    __tablename__ = "device_enrollments"
    __table_args__ = (
        Index("ix_device_enrollments_user_status", "user_id", "status"),
        Index("ix_device_enrollments_fingerprint", "key_fingerprint"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    status: Mapped[str] = mapped_column(String(20), default=DeviceEnrollmentStatus.PENDING)
    # SubjectPublicKeyInfo (DER, base64url) ключа ECDSA P-256 устройства и его SHA-256.
    public_key: Mapped[str] = mapped_column(String(255))
    key_fingerprint: Mapped[str] = mapped_column(String(64))
    model_version: Mapped[str] = mapped_column(String(32))
    # Одноразовый код, который студент показывает сотруднику; хранится только хэш.
    code_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    code_expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    code_attempts: Mapped[int] = mapped_column(Integer, default=0)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    confirmed_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    confirmed_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class LocalIdentityConfirmation(Base):
    """Подтверждение личности перед попыткой LOCAL_ONLY: без снимка и без признаков лица.

    ``LOCAL_DEVICE`` — сверка на зарегистрированном устройстве (подпись ключом устройства),
    ``IN_PERSON`` — сотрудник проверил документ очно (утверждённая альтернатива),
    ``SERVER_1TO1`` — серверная проверка HYBRID_IDENTITY, ``DOCUMENT_RECHECK`` — повторная сверка
    документа во время экзамена HYBRID_IDENTITY (не допуск).
    """

    __tablename__ = "local_identity_confirmations"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    method: Mapped[str] = mapped_column(String(20))
    enrollment_id: Mapped[str | None] = mapped_column(
        ForeignKey("device_enrollments.id"), nullable=True
    )
    confirmed_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class FaceReference(Base):
    """Эталонное фото лица студента (снимается при первом входе) и его биометрический шаблон.

    Фото лежит в закрытом хранилище, шаблон (эмбеддинг) — в БД только в зашифрованном виде.
    Активный эталон у пользователя один; сброс администратором переводит его в REVOKED и
    удаляет фото и шаблон.
    """

    __tablename__ = "face_references"
    __table_args__ = (Index("ix_face_references_user_status", "user_id", "status"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    status: Mapped[str] = mapped_column(String(20), default=FaceReferenceStatus.PENDING)
    # NULL — фото не хранится, только шаблон (эталон зарегистрирован сотрудником, HYB-03).
    object_key: Mapped[str | None] = mapped_column(binary_string(512), unique=True, nullable=True)
    media_type: Mapped[str] = mapped_column(String(100))
    sha256: Mapped[str] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(Integer)
    embedding_encrypted: Mapped[str | None] = mapped_column(Text, nullable=True)
    model_version: Mapped[str] = mapped_column(String(100))
    consent_version: Mapped[str] = mapped_column(String(64))
    details_json: Mapped[dict[str, Any] | None] = mapped_column(JSON, nullable=True)
    # Утверждённый источник эталона (ADR-013 §7.2), пишет только сервер по решению сотрудника:
    # NULL — снимок самого студента при первом входе; для допуска HYBRID_IDENTITY он не годится.
    # details_json для этого не используется: туда попадают сведения клиента.
    source: Mapped[str | None] = mapped_column(String(32), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    revoked_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    revoked_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True)


class HybridIdentityAttempt(Base):
    """Серверная проверка личности перед попыткой HYBRID_IDENTITY (ADR-013): одноразовый
    challenge и итог одной пробы. Изображение, признаки лица и сходство не хранятся.

    ``admitted_session_id`` заполняется только у пробы, которая допустила попытку: уникальность
    даёт не больше одного серверного допуска на попытку даже при гонке запросов.
    """

    __tablename__ = "hybrid_identity_attempts"
    __table_args__ = (Index("ix_hybrid_identity_attempts_session", "session_id", "created_at"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"))
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    # SHA-256 одноразового значения challenge; само значение знает только клиент.
    challenge_hash: Mapped[str] = mapped_column(String(64), unique=True)
    policy_version: Mapped[str] = mapped_column(String(32))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime)
    used_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    outcome: Mapped[str | None] = mapped_column(String(20), nullable=True)
    reason: Mapped[str | None] = mapped_column(String(40), nullable=True)
    algorithm_version: Mapped[str | None] = mapped_column(String(100), nullable=True)
    pad_version: Mapped[str | None] = mapped_column(String(100), nullable=True)
    admitted_session_id: Mapped[str | None] = mapped_column(String(36), nullable=True, unique=True)


class ProctoringEvent(Base):
    __tablename__ = "proctoring_events"
    __table_args__ = (
        UniqueConstraint("session_id", "sequence_number", name="uq_event_session_sequence"),
        Index("ix_events_session_started", "session_id", "started_at"),
        Index("ix_events_org_created", "organization_id", "created_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    sequence_number: Mapped[int] = mapped_column(Integer)
    event_type: Mapped[str] = mapped_column(String(64))
    source: Mapped[str] = mapped_column(String(32))
    started_at: Mapped[datetime] = mapped_column(UTCDateTime)
    ended_at: Mapped[datetime | None] = mapped_column(UTCDateTime)
    confidence: Mapped[float | None] = mapped_column(Numeric(5, 4))
    quality_score: Mapped[float | None] = mapped_column(Numeric(5, 4))
    severity: Mapped[str] = mapped_column(String(20))
    model_version: Mapped[str | None] = mapped_column(String(100))
    payload_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class SessionRisk(Base):
    __tablename__ = "session_risk"
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), primary_key=True)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    score: Mapped[float] = mapped_column(Numeric(5, 4), default=0)
    academic_raw: Mapped[float] = mapped_column(Numeric(5, 4), default=0)
    profile: Mapped[str] = mapped_column(String(20), default=RiskProfile.BALANCED)
    rule_version: Mapped[str] = mapped_column(String(100))
    factors_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON)
    technical_json: Mapped[list[str]] = mapped_column(JSON)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class RiskSnapshot(Base):
    __tablename__ = "risk_snapshots"
    __table_args__ = (Index("ix_risk_snapshots_session_created", "session_id", "created_at"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    score: Mapped[float] = mapped_column(Numeric(5, 4))
    academic_raw: Mapped[float] = mapped_column(Numeric(5, 4))
    profile: Mapped[str] = mapped_column(String(20))
    rule_version: Mapped[str] = mapped_column(String(100))
    factors_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class EvidenceKind(StrEnum):
    # Клип вокруг события (7 с до и после триггера).
    CLIP = "CLIP"
    # Фрагмент полной записи попытки (app/recording_api.py), по порядку segment_index.
    RECORDING = "RECORDING"


class EvidenceArtifact(Base):
    __tablename__ = "evidence_artifacts"
    __table_args__ = (
        UniqueConstraint("session_id", "idempotency_key", name="uq_evidence_idempotency"),
        Index("ix_evidence_org_session", "organization_id", "session_id"),
        Index("ix_evidence_retention", "status", "expires_at"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    idempotency_key: Mapped[str] = mapped_column(binary_string(64))
    object_key: Mapped[str] = mapped_column(binary_string(512), unique=True)
    status: Mapped[str] = mapped_column(String(20), default=EvidenceStatus.PENDING)
    media_type: Mapped[str] = mapped_column(String(100))
    codec: Mapped[str] = mapped_column(String(50))
    sha256: Mapped[str] = mapped_column(String(64))
    size_bytes: Mapped[int] = mapped_column(Integer)
    duration_ms: Mapped[int] = mapped_column(Integer)
    started_at: Mapped[datetime] = mapped_column(UTCDateTime)
    ended_at: Mapped[datetime] = mapped_column(UTCDateTime)
    trigger_event_ids: Mapped[list[str]] = mapped_column(JSON)
    kind: Mapped[str] = mapped_column(String(16), default=EvidenceKind.CLIP, server_default="CLIP")
    segment_index: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    uploaded_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime)
    deleted_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class ProctoringIncident(Base):
    __tablename__ = "proctoring_incidents"
    __table_args__ = (
        Index("ix_incidents_org_status", "organization_id", "status"),
        Index("ix_incidents_session_time", "session_id", "started_at"),
        Index("ix_incidents_org_status_updated", "organization_id", "status", "updated_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    status: Mapped[str] = mapped_column(String(24), default=IncidentStatus.NEW)
    severity: Mapped[str] = mapped_column(String(20))
    title: Mapped[str] = mapped_column(String(255))
    # Тип первого события: UI локализует заголовок по нему (title — англ. запасной).
    primary_event_type: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # AUTO — сгруппировано из AI/браузерных событий, MANUAL — создано проктором,
    # TECHNICAL — технические события (не подлежат подтверждению как нарушение).
    kind: Mapped[str] = mapped_column(String(16), default=IncidentKind.AUTO)
    created_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    escalated_to: Mapped[str | None] = mapped_column(String(20), nullable=True)
    escalated_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    escalation_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    started_at: Mapped[datetime] = mapped_column(UTCDateTime)
    ended_at: Mapped[datetime] = mapped_column(UTCDateTime)
    event_count: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class IncidentEvent(Base):
    __tablename__ = "incident_events"
    incident_id: Mapped[str] = mapped_column(
        ForeignKey("proctoring_incidents.id"), primary_key=True
    )
    event_id: Mapped[str] = mapped_column(ForeignKey("proctoring_events.id"), primary_key=True)
    linked_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class IncidentReview(Base):
    __tablename__ = "incident_reviews"
    __table_args__ = (
        UniqueConstraint("incident_id", "idempotency_key", name="uq_review_idempotency"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    incident_id: Mapped[str] = mapped_column(ForeignKey("proctoring_incidents.id"), index=True)
    reviewer_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    decision: Mapped[str] = mapped_column(String(24))
    rationale: Mapped[str] = mapped_column(Text)
    previous_status: Mapped[str] = mapped_column(String(24))
    idempotency_key: Mapped[str] = mapped_column(binary_string(64))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class ProctoringPolicy(Base):
    __tablename__ = "proctoring_policies"
    __table_args__ = (
        UniqueConstraint("organization_id", "name", "version", name="uq_policy_version"),
        Index("ix_policy_org_active", "organization_id", "is_active"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    name: Mapped[str] = mapped_column(String(255))
    version: Mapped[int] = mapped_column(Integer)
    mode: Mapped[str] = mapped_column(String(24), default="HYBRID")
    risk_profile: Mapped[str] = mapped_column(String(24), default=RiskProfile.BALANCED)
    settings_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    is_active: Mapped[bool] = mapped_column(Boolean, default=False)
    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class IntegrationConnection(Base):
    __tablename__ = "integration_connections"
    __table_args__ = (
        UniqueConstraint("organization_id", "provider", "name", name="uq_integration_name"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    provider: Mapped[str] = mapped_column(String(32))
    name: Mapped[str] = mapped_column(String(255))
    endpoint: Mapped[str] = mapped_column(String(1000))
    config_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    encrypted_secret: Mapped[str | None] = mapped_column(Text, nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class IntegrationSyncJob(Base):
    __tablename__ = "integration_sync_jobs"
    __table_args__ = (
        UniqueConstraint("connection_id", "idempotency_key", name="uq_sync_idempotency"),
        Index("ix_sync_jobs_status_started", "status", "started_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    connection_id: Mapped[str] = mapped_column(ForeignKey("integration_connections.id"), index=True)
    direction: Mapped[str] = mapped_column(String(16), default="IMPORT")
    status: Mapped[str] = mapped_column(String(20), default=SyncJobStatus.RUNNING)
    idempotency_key: Mapped[str] = mapped_column(binary_string(64))
    counts_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    error_code: Mapped[str | None] = mapped_column(String(100), nullable=True)
    started_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    finished_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class ExternalEntity(Base):
    __tablename__ = "external_entities"
    __table_args__ = (
        UniqueConstraint("connection_id", "entity_type", "external_id", name="uq_external_entity"),
        Index("ix_external_org_type", "organization_id", "entity_type"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    connection_id: Mapped[str] = mapped_column(ForeignKey("integration_connections.id"), index=True)
    entity_type: Mapped[str] = mapped_column(String(32))
    external_id: Mapped[str] = mapped_column(binary_string(255))
    payload_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    checksum: Mapped[str] = mapped_column(String(64))
    synced_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class MediaFile(Base):
    """Файлы вне evidence: вложения вопросов и файлы ответов студентов (IMAGE_FILE)."""

    __tablename__ = "media_files"
    __table_args__ = (Index("ix_media_files_org_kind", "organization_id", "kind"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    kind: Mapped[str] = mapped_column(String(32))
    status: Mapped[str] = mapped_column(String(20), default=MediaStatus.AVAILABLE)
    object_key: Mapped[str] = mapped_column(binary_string(512), unique=True)
    media_type: Mapped[str] = mapped_column(String(100))
    filename: Mapped[str] = mapped_column(String(255))
    size_bytes: Mapped[int] = mapped_column(Integer)
    sha256: Mapped[str] = mapped_column(String(64))
    uploaded_by: Mapped[str] = mapped_column(ForeignKey("users.id"))
    question_id: Mapped[str | None] = mapped_column(
        ForeignKey("questions.id"), nullable=True, index=True
    )
    session_id: Mapped[str | None] = mapped_column(
        ForeignKey("exam_sessions.id"), nullable=True, index=True
    )
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    expires_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    deleted_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class ProctorMessage(Base):
    """Нейтральное сообщение проктора студенту во время экзамена (ТЗ §9)."""

    __tablename__ = "proctor_messages"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    sender_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    body: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    acknowledged_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class Appeal(Base):
    """Апелляция студента на подтверждённый инцидент; решение — отдельной записью."""

    __tablename__ = "appeals"
    __table_args__ = (
        UniqueConstraint("incident_id", name="uq_appeals_incident"),
        Index("ix_appeals_org_status", "organization_id", "status"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    incident_id: Mapped[str] = mapped_column(ForeignKey("proctoring_incidents.id"))
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"), index=True)
    student_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    rationale: Mapped[str] = mapped_column(Text)
    status: Mapped[str] = mapped_column(String(20), default=AppealStatus.OPEN)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    resolved_by: Mapped[str | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    resolution_rationale: Mapped[str | None] = mapped_column(Text, nullable=True)


class PostTestRound(Base):
    """Optional dialogue, never an exam question, grade or StudentAnswer."""

    __tablename__ = "post_test_rounds"
    options: Mapped[dict | None] = mapped_column(JSON)
    __table_args__ = (
        UniqueConstraint("session_id", "submitted_at", name="uq_post_test_submission"),
        Index("ix_post_test_queue", "state", "available_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"))
    submitted_at: Mapped[datetime] = mapped_column(UTCDateTime)
    state: Mapped[str] = mapped_column(String(12), default="WAITING")
    available_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    language: Mapped[str] = mapped_column(String(2), default="ru")
    questions: Mapped[list[str]] = mapped_column(JSON, default=list)
    answers: Mapped[list[str]] = mapped_column(JSON, default=list)
