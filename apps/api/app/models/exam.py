"""Курсы, банки вопросов, экзамены, назначения, сессии, ответы, identity checks (ТЗ §8, §11, §12, §20)."""

from __future__ import annotations

from datetime import datetime
from enum import StrEnum
from typing import Any

from sqlalchemy import Boolean, Enum, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.db import Base, IdMixin, TimestampMixin, UTCDateTime
from ..core.states import ExamStatus, ProctoringMode, SessionStatus


class QuestionType(StrEnum):
    """Минимальный набор типов вопросов (ТЗ §11)."""

    SINGLE_CHOICE = "single_choice"
    MULTIPLE_CHOICE = "multiple_choice"
    TRUE_FALSE = "true_false"
    SHORT_TEXT = "short_text"
    ESSAY = "essay"
    NUMERIC = "numeric"
    MATCHING = "matching"
    ORDERING = "ordering"
    FILL_IN_THE_BLANK = "fill_in_the_blank"
    FILE_UPLOAD = "file_upload"  # question with image/file


AUTO_GRADED_TYPES = {
    QuestionType.SINGLE_CHOICE,
    QuestionType.MULTIPLE_CHOICE,
    QuestionType.TRUE_FALSE,
    QuestionType.NUMERIC,
    QuestionType.MATCHING,
    QuestionType.ORDERING,
    QuestionType.FILL_IN_THE_BLANK,
    QuestionType.SHORT_TEXT,  # авто при наличии accepted_answers, иначе ручная
}


class ResultsVisibility(StrEnum):
    IMMEDIATELY = "immediately"
    AFTER_REVIEW = "after_review"
    AFTER_WINDOW = "after_window"
    HIDDEN = "hidden"


class OfflinePolicy(StrEnum):
    """Поведение при длительном offline (ТЗ §23)."""

    CONTINUE = "continue"
    PAUSE = "pause"
    TERMINATE = "terminate"


class GradingStatus(StrEnum):
    NOT_GRADED = "NOT_GRADED"
    AUTO_GRADED = "AUTO_GRADED"
    PENDING_MANUAL = "PENDING_MANUAL"
    GRADED = "GRADED"


class IdentityStatus(StrEnum):
    NOT_REQUIRED = "NOT_REQUIRED"
    PENDING = "PENDING"
    VERIFIED = "VERIFIED"
    RETRY = "RETRY"
    FAILED = "FAILED"
    SKIPPED = "SKIPPED"


def _enum(e: type[StrEnum], length: int = 32) -> Enum:
    return Enum(e, native_enum=False, length=length, values_callable=lambda x: [i.value for i in x])


class Course(IdMixin, TimestampMixin, Base):
    __tablename__ = "courses"
    __table_args__ = (UniqueConstraint("organization_id", "code", name="uq_courses_org_code"),)

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    department_id: Mapped[str | None] = mapped_column(ForeignKey("departments.id", ondelete="SET NULL"), nullable=True)
    code: Mapped[str] = mapped_column(String(64), nullable=False)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    external_id: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)  # Platonus discipline id
    is_archived: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)


class QuestionBank(IdMixin, TimestampMixin, Base):
    __tablename__ = "question_banks"

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    course_id: Mapped[str | None] = mapped_column(ForeignKey("courses.id", ondelete="SET NULL"), nullable=True, index=True)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    categories: Mapped[list[Any] | None] = mapped_column(nullable=True)
    is_archived: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    # собственный банк экзамена: вопросы, созданные прямо на вкладке «Вопросы» экзамена (без ручной работы с банками)
    exam_id: Mapped[str | None] = mapped_column(ForeignKey("exams.id", ondelete="SET NULL"), nullable=True, index=True)

    questions: Mapped[list[Question]] = relationship(back_populates="bank", cascade="all, delete-orphan")


class Question(IdMixin, TimestampMixin, Base):
    __tablename__ = "questions"
    __table_args__ = (Index("ix_questions_bank_type", "bank_id", "question_type"),)

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    bank_id: Mapped[str] = mapped_column(ForeignKey("question_banks.id", ondelete="CASCADE"), nullable=False, index=True)
    question_type: Mapped[QuestionType] = mapped_column(_enum(QuestionType), nullable=False)
    text: Mapped[str] = mapped_column(Text, nullable=False)
    explanation: Mapped[str | None] = mapped_column(Text, nullable=True)
    category: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)
    tags: Mapped[list[Any] | None] = mapped_column(nullable=True)
    difficulty: Mapped[int] = mapped_column(Integer, default=3, nullable=False)  # 1..5
    default_points: Mapped[float] = mapped_column(Float, default=1.0, nullable=False)
    config: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    """Конфигурация по типу: numeric {answer, tolerance}, short_text {accepted_answers, case_sensitive},
    matching {pairs:[{left,right}]}, ordering {items:[...]} (правильный порядок = порядок items),
    fill_in_the_blank {blanks:[{key, accepted:[...]}]}, file_upload {allowed_extensions, max_size_mb}, essay {min_words}."""
    media_file_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    media_url: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    stats: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # качество вопроса: p-value, discrimination

    bank: Mapped[QuestionBank] = relationship(back_populates="questions")
    options: Mapped[list[AnswerOption]] = relationship(
        back_populates="question", cascade="all, delete-orphan", order_by="AnswerOption.order_index", lazy="selectin"
    )


class AnswerOption(IdMixin, Base):
    __tablename__ = "answer_options"

    question_id: Mapped[str] = mapped_column(ForeignKey("questions.id", ondelete="CASCADE"), nullable=False, index=True)
    text: Mapped[str] = mapped_column(Text, nullable=False)
    is_correct: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    order_index: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    match_key: Mapped[str | None] = mapped_column(String(64), nullable=True)  # matching: ключ пары
    payload: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)

    question: Mapped[Question] = relationship(back_populates="options")


class Exam(IdMixin, TimestampMixin, Base):
    __tablename__ = "exams"

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    course_id: Mapped[str | None] = mapped_column(ForeignKey("courses.id", ondelete="SET NULL"), nullable=True, index=True)
    owner_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    instructions: Mapped[str | None] = mapped_column(Text, nullable=True)
    rules_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[ExamStatus] = mapped_column(_enum(ExamStatus), default=ExamStatus.DRAFT, nullable=False, index=True)
    window_start: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    window_end: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    duration_minutes: Mapped[int] = mapped_column(Integer, default=60, nullable=False)
    max_attempts: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    shuffle_questions: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    shuffle_options: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    pass_score_percent: Mapped[float | None] = mapped_column(Float, nullable=True)
    proctoring_mode: Mapped[ProctoringMode] = mapped_column(_enum(ProctoringMode), default=ProctoringMode.HYBRID, nullable=False)
    policy_id: Mapped[str | None] = mapped_column(ForeignKey("proctoring_policies.id", ondelete="SET NULL"), nullable=True)
    ai_profile_id: Mapped[str | None] = mapped_column(ForeignKey("ai_profiles.id", ondelete="SET NULL"), nullable=True)
    detectors: Mapped[list[Any] | None] = mapped_column(nullable=True)  # переопределение набора детекторов (ТЗ §8)
    allowed_materials: Mapped[list[Any] | None] = mapped_column(nullable=True)
    allowed_urls: Mapped[list[Any] | None] = mapped_column(nullable=True)
    results_visibility: Mapped[ResultsVisibility] = mapped_column(_enum(ResultsVisibility), default=ResultsVisibility.AFTER_REVIEW, nullable=False)
    appeals_enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    appeal_window_hours: Mapped[int] = mapped_column(Integer, default=72, nullable=False)
    offline_policy: Mapped[OfflinePolicy] = mapped_column(_enum(OfflinePolicy), default=OfflinePolicy.CONTINUE, nullable=False)
    offline_grace_seconds: Mapped[int] = mapped_column(Integer, default=300, nullable=False)
    require_identity: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    require_screen_share: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    require_fullscreen: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    require_camera: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    require_mic: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    block_copy_paste: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    lockdown_level: Mapped[str] = mapped_column(String(16), default="web", nullable=False)  # web|seb (ТЗ §14)
    external_id: Mapped[str | None] = mapped_column(String(128), nullable=True, index=True)  # Platonus/LMS
    version: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    published_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)

    sections: Mapped[list[ExamSection]] = relationship(back_populates="exam", cascade="all, delete-orphan", order_by="ExamSection.order_index", lazy="selectin")
    assignments: Mapped[list[ExamAssignment]] = relationship(back_populates="exam", cascade="all, delete-orphan")


class ExamSection(IdMixin, Base):
    __tablename__ = "exam_sections"

    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id", ondelete="CASCADE"), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(255), nullable=False)
    order_index: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    bank_id: Mapped[str | None] = mapped_column(ForeignKey("question_banks.id", ondelete="SET NULL"), nullable=True)
    random_count: Mapped[int | None] = mapped_column(Integer, nullable=True)  # random selection: N из вопросов секции
    shuffle_questions: Mapped[bool | None] = mapped_column(Boolean, nullable=True)
    points_override: Mapped[float | None] = mapped_column(Float, nullable=True)

    exam: Mapped[Exam] = relationship(back_populates="sections")
    questions: Mapped[list[ExamSectionQuestion]] = relationship(
        back_populates="section", cascade="all, delete-orphan", order_by="ExamSectionQuestion.order_index", lazy="selectin"
    )


class ExamSectionQuestion(IdMixin, Base):
    __tablename__ = "exam_section_questions"
    __table_args__ = (UniqueConstraint("section_id", "question_id", name="uq_exam_section_questions_section_question"),)

    section_id: Mapped[str] = mapped_column(ForeignKey("exam_sections.id", ondelete="CASCADE"), nullable=False, index=True)
    question_id: Mapped[str] = mapped_column(ForeignKey("questions.id", ondelete="CASCADE"), nullable=False, index=True)
    order_index: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    points: Mapped[float | None] = mapped_column(Float, nullable=True)

    section: Mapped[ExamSection] = relationship(back_populates="questions")
    question: Mapped[Question] = relationship(lazy="joined")


class ExamAssignment(IdMixin, TimestampMixin, Base):
    """Назначение экзамена студенту или группе (ТЗ §8)."""

    __tablename__ = "exam_assignments"
    __table_args__ = (
        Index("ix_exam_assignments_exam_user", "exam_id", "user_id"),
        Index("ix_exam_assignments_exam_group", "exam_id", "group_id"),
    )

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id", ondelete="CASCADE"), nullable=False)
    user_id: Mapped[str | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=True)
    group_id: Mapped[str | None] = mapped_column(ForeignKey("groups.id", ondelete="CASCADE"), nullable=True)
    assigned_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    window_start: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    window_end: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    max_attempts: Mapped[int | None] = mapped_column(Integer, nullable=True)
    extra_time_minutes: Mapped[int] = mapped_column(Integer, default=0, nullable=False)  # accommodations
    accommodations: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # disabled_detectors и т.п. (ТЗ §27)
    proctor_ids: Mapped[list[Any] | None] = mapped_column(nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)

    exam: Mapped[Exam] = relationship(back_populates="assignments")


class ExamSession(IdMixin, TimestampMixin, Base):
    """Сессия экзамена; lifecycle по ТЗ §35."""

    __tablename__ = "exam_sessions"
    __table_args__ = (
        Index("ix_exam_sessions_exam_status", "exam_id", "status"),
        Index("ix_exam_sessions_user_exam", "user_id", "exam_id"),
        UniqueConstraint("exam_id", "user_id", "attempt_no", name="uq_exam_sessions_attempt"),
    )

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id", ondelete="CASCADE"), nullable=False)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    assignment_id: Mapped[str | None] = mapped_column(ForeignKey("exam_assignments.id", ondelete="SET NULL"), nullable=True)
    attempt_no: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    status: Mapped[SessionStatus] = mapped_column(_enum(SessionStatus), default=SessionStatus.CREATED, nullable=False, index=True)
    proctoring_mode: Mapped[ProctoringMode] = mapped_column(_enum(ProctoringMode), default=ProctoringMode.HYBRID, nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    deadline_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)  # server deadline (ТЗ §23)
    submitted_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    completed_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    terminated_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    terminated_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    termination_reason: Mapped[str | None] = mapped_column(String(255), nullable=True)
    question_order: Mapped[list[Any] | None] = mapped_column(nullable=True)  # snapshot выбранных вопросов и порядка
    option_orders: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # перемешанные варианты по вопросу
    policy_snapshot: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # фиксируется при старте (ТЗ §22)
    ai_profile_snapshot: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    model_versions: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # ai model versions (ТЗ §22)
    policy_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    ai_profile_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    consent_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    consent_accepted_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    system_check: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    identity_status: Mapped[IdentityStatus] = mapped_column(_enum(IdentityStatus), default=IdentityStatus.PENDING, nullable=False)
    sensor_status: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    last_heartbeat_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    last_event_seq: Mapped[int] = mapped_column(Integer, default=0, nullable=False)  # подтверждённый sequence (ТЗ §23)
    offline_since: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    offline_seconds_total: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    reconnect_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    client_info: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # браузер, GPU/WASM backend, устройство
    ip: Mapped[str | None] = mapped_column(String(64), nullable=True)
    user_agent: Mapped[str | None] = mapped_column(String(512), nullable=True)
    score: Mapped[float | None] = mapped_column(Float, nullable=True)
    max_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    grading_status: Mapped[GradingStatus] = mapped_column(_enum(GradingStatus), default=GradingStatus.NOT_GRADED, nullable=False)
    risk_score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    risk_level: Mapped[str] = mapped_column(String(16), default="low", nullable=False)
    technical_score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    extra_time_minutes: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    results_released_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    # авто-вердикт OpenProctorAI (ADR-022) — вместо статуса flagged; lifecycle §35 не меняется
    verdict: Mapped[str | None] = mapped_column(String(16), nullable=True)  # passed|failed|suspicious|warning|violation
    ai_summary: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # total_violations, total_severity, type_counts, ...
    # решение человека («Засчитать»/«Аннулировать»); пересчёт вердикта его никогда не перезаписывает
    verdict_override: Mapped[str | None] = mapped_column(String(16), nullable=True)  # passed|annulled
    override_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    override_by: Mapped[str | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    override_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)

    answers: Mapped[list[StudentAnswer]] = relationship(back_populates="session", cascade="all, delete-orphan")

    @property
    def annulled(self) -> bool:
        """Результат аннулирован человеком — единственное, что из вердикта видит студент (ADR-022)."""
        return self.verdict_override == "annulled"


class StudentAnswer(IdMixin, TimestampMixin, Base):
    __tablename__ = "student_answers"
    __table_args__ = (UniqueConstraint("session_id", "question_id", name="uq_student_answers_session_question"),)

    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"), nullable=False, index=True)
    question_id: Mapped[str] = mapped_column(ForeignKey("questions.id", ondelete="CASCADE"), nullable=False, index=True)
    answer: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    version: Mapped[int] = mapped_column(Integer, default=0, nullable=False)  # каждое изменение имеет версию (ТЗ §11)
    is_final: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    auto_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    manual_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    max_points: Mapped[float] = mapped_column(Float, default=1.0, nullable=False)
    grading_status: Mapped[GradingStatus] = mapped_column(_enum(GradingStatus), default=GradingStatus.NOT_GRADED, nullable=False)
    graded_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    graded_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    grader_comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    last_client_timestamp: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)

    session: Mapped[ExamSession] = relationship(back_populates="answers")
    revisions: Mapped[list[AnswerRevision]] = relationship(back_populates="student_answer", cascade="all, delete-orphan", order_by="AnswerRevision.version")


class AnswerRevision(IdMixin, Base):
    """История изменений ответа: версия, client/server timestamp, идемпотентный ключ (ТЗ §11, §23)."""

    __tablename__ = "answer_revisions"
    __table_args__ = (
        UniqueConstraint("answer_id", "version", name="uq_answer_revisions_answer_version"),
        UniqueConstraint("idempotency_key", name="uq_answer_revisions_idempotency_key"),
    )

    answer_id: Mapped[str] = mapped_column(ForeignKey("student_answers.id", ondelete="CASCADE"), nullable=False, index=True)
    version: Mapped[int] = mapped_column(Integer, nullable=False)
    answer: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    idempotency_key: Mapped[str] = mapped_column(String(64), nullable=False)
    client_timestamp: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    server_timestamp: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    source: Mapped[str] = mapped_column(String(16), default="online", nullable=False)  # online|offline_sync|admin
    actor_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)  # для административной процедуры

    student_answer: Mapped[StudentAnswer] = relationship(back_populates="revisions")


class IdentityCheck(IdMixin, Base):
    """Результат face verification / liveness (ТЗ §12): model_version, confidence, quality_score, timestamp."""

    __tablename__ = "identity_checks"

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    check_type: Mapped[str] = mapped_column(String(32), nullable=False)  # face_verify|liveness_passive|liveness_active|periodic
    result: Mapped[str] = mapped_column(String(16), nullable=False)  # passed|failed|retry|skipped
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    quality_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    threshold: Mapped[float | None] = mapped_column(Float, nullable=True)
    model_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    challenge: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # blink|turn_left|look_up ...
    reference_media_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    capture_media_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    reason: Mapped[str | None] = mapped_column(String(255), nullable=True)  # low_light|low_quality|...
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=lambda: __import__("datetime").datetime.now(__import__("datetime").UTC), nullable=False)
