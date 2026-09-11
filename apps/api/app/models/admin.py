"""AI-модели/профили, политики, настройки, интеграции, sync jobs, audit, уведомления (ТЗ §10, §15, §19, §20, §22)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import BigInteger, Boolean, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.db import Base, IdMixin, TimestampMixin, UTCDateTime


def _now() -> datetime:
    from ..core.time import utcnow

    return utcnow()


class AIModel(IdMixin, TimestampMixin, Base):
    __tablename__ = "ai_models"

    code: Mapped[str] = mapped_column(String(64), unique=True, nullable=False)  # face_landmarker, object_detector, vad...
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    task: Mapped[str] = mapped_column(String(32), nullable=False)  # face|object|audio|pose|identity
    vendor: Mapped[str | None] = mapped_column(String(64), nullable=True)
    runtime: Mapped[str | None] = mapped_column(String(32), nullable=True)  # mediapipe|onnxruntime-web|webaudio
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    limitations: Mapped[str | None] = mapped_column(Text, nullable=True)  # model card (ТЗ §32)

    versions: Mapped[list[AIModelVersion]] = relationship(back_populates="model", cascade="all, delete-orphan", lazy="selectin")


class AIModelVersion(IdMixin, TimestampMixin, Base):
    __tablename__ = "ai_model_versions"
    __table_args__ = (UniqueConstraint("model_id", "version", name="uq_ai_model_versions_model_version"),)

    model_id: Mapped[str] = mapped_column(ForeignKey("ai_models.id", ondelete="CASCADE"), nullable=False, index=True)
    version: Mapped[str] = mapped_column(String(64), nullable=False)
    artifact_url: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    size_bytes: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    metrics: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # precision/recall/F1/FPR/FNR (ТЗ §37)
    thresholds: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    supported_backends: Mapped[list[Any] | None] = mapped_column(nullable=True)  # webgpu|wasm|cpu
    is_active: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    released_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)

    model: Mapped[AIModel] = relationship(back_populates="versions")


class AIProfile(IdMixin, TimestampMixin, Base):
    """Профиль чувствительности Risk Engine (Low/Balanced/Strict/Custom), версионирован (ТЗ §15)."""

    __tablename__ = "ai_profiles"
    __table_args__ = (Index("ix_ai_profiles_org_kind", "organization_id", "kind"),)

    organization_id: Mapped[str | None] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=True)  # None = глобальный шаблон
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    kind: Mapped[str] = mapped_column(String(16), nullable=False)  # low|balanced|strict|custom
    version: Mapped[str] = mapped_column(String(64), nullable=False)
    rule_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    config: Mapped[dict[str, Any]] = mapped_column(nullable=False)  # weights, gammas, levels, window... (см. profiles.json)
    disabled_signals: Mapped[list[Any] | None] = mapped_column(nullable=True)  # accommodations (ТЗ §27)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    change_note: Mapped[str | None] = mapped_column(Text, nullable=True)


class ProctoringPolicy(IdMixin, TimestampMixin, Base):
    """Глобальные и шаблонные политики прокторинга (ТЗ §10)."""

    __tablename__ = "proctoring_policies"

    organization_id: Mapped[str | None] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    version: Mapped[str] = mapped_column(String(64), nullable=False)
    is_template: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    mode: Mapped[str] = mapped_column(String(24), default="HYBRID", nullable=False)
    detectors: Mapped[dict[str, Any]] = mapped_column(nullable=False)  # {face_presence: true, phone_object: true, ...}
    thresholds: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # per-detector пороги/длительности
    identity: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # {face_verification, liveness: passive|active, threshold, periodic_minutes}
    evidence: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # {pre_seconds, post_seconds, retention_days, screen_clips}
    offline: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # {policy, grace_seconds}
    browser: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # {require_fullscreen, require_screen_share, block_copy_paste, lockdown}
    privacy: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # {notice_version, store_biometric_template, live_video_allowed, screen_monitoring}
    ai_profile_id: Mapped[str | None] = mapped_column(ForeignKey("ai_profiles.id", ondelete="SET NULL"), nullable=True)
    inference: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # {min_fps, max_fps, backend_preference}
    # чувствительность детекторов OpenProctorAI (слайдеры 0–100, object_confidence, detect_noise), ADR-022
    sensitivity: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)


class SystemSetting(IdMixin, Base):
    __tablename__ = "system_settings"
    __table_args__ = (UniqueConstraint("organization_id", "key", name="uq_system_settings_org_key"),)

    organization_id: Mapped[str | None] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=True)
    key: Mapped[str] = mapped_column(String(128), nullable=False, index=True)
    value: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    is_secret: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    updated_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, onupdate=_now, nullable=False)


class IntegrationConnection(IdMixin, TimestampMixin, Base):
    """Подключение внешней системы через adapter layer (ТЗ §19, ADR-008)."""

    __tablename__ = "integration_connections"
    __table_args__ = (UniqueConstraint("organization_id", "provider", "name", name="uq_integration_connections_org_provider_name"),)

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    provider: Mapped[str] = mapped_column(String(32), nullable=False)  # platonus|moodle_lti|lms_rest|ldap|oidc|saml|smtp|sms
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    config: Mapped[dict[str, Any]] = mapped_column(nullable=False)  # несекретная конфигурация
    secret_ref: Mapped[str | None] = mapped_column(String(255), nullable=True)  # ссылка на секрет (Vault/K8s Secret/env)
    is_enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    status: Mapped[str] = mapped_column(String(16), default="unknown", nullable=False)  # ok|error|unknown
    status_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    last_sync_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    schedule_cron: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)

    jobs: Mapped[list[SyncJob]] = relationship(back_populates="connection", cascade="all, delete-orphan")


class SyncJob(IdMixin, Base):
    __tablename__ = "sync_jobs"
    __table_args__ = (Index("ix_sync_jobs_connection_started", "connection_id", "started_at"),)

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    connection_id: Mapped[str] = mapped_column(ForeignKey("integration_connections.id", ondelete="CASCADE"), nullable=False)
    job_type: Mapped[str] = mapped_column(String(48), nullable=False)  # platonus.students|platonus.results|ldap.users|...
    status: Mapped[str] = mapped_column(String(16), default="queued", nullable=False)  # queued|running|done|failed
    celery_task_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    idempotency_key: Mapped[str | None] = mapped_column(String(64), nullable=True, unique=True)
    requested_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    started_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    stats: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # created/updated/skipped/errors
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, nullable=False)

    connection: Mapped[IntegrationConnection] = relationship(back_populates="jobs")


class AuditLog(Base):
    """Неизменяемый журнал (ТЗ §22): actor, action, object, old/new, IP/device, timestamp + hash-chain."""

    __tablename__ = "audit_logs"
    __table_args__ = (
        Index("ix_audit_logs_org_created", "organization_id", "created_at"),
        Index("ix_audit_logs_object", "object_type", "object_id"),
        Index("ix_audit_logs_actor", "actor_id", "created_at"),
    )

    seq: Mapped[int] = mapped_column(BigInteger().with_variant(Integer, "sqlite"), primary_key=True, autoincrement=True)
    organization_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    actor_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    actor_role: Mapped[str | None] = mapped_column(String(32), nullable=True)
    action: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    object_type: Mapped[str] = mapped_column(String(48), nullable=False)
    object_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    old_values: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    new_values: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    details: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    ip: Mapped[str | None] = mapped_column(String(64), nullable=True)
    user_agent: Mapped[str | None] = mapped_column(String(512), nullable=True)
    device: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    correlation_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, nullable=False)
    prev_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    entry_hash: Mapped[str] = mapped_column(String(64), nullable=False)


class Notification(IdMixin, Base):
    __tablename__ = "notifications"
    __table_args__ = (Index("ix_notifications_user_created", "user_id", "created_at"),)

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id: Mapped[str | None] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=True)
    channel: Mapped[str] = mapped_column(String(16), nullable=False)  # email|sms|internal
    template: Mapped[str | None] = mapped_column(String(64), nullable=True)
    subject: Mapped[str | None] = mapped_column(String(255), nullable=True)
    body: Mapped[str] = mapped_column(Text, nullable=False)
    recipient: Mapped[str | None] = mapped_column(String(255), nullable=True)  # email/phone для внешних каналов
    status: Mapped[str] = mapped_column(String(16), default="pending", nullable=False)  # pending|sent|failed|read
    payload: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    sent_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    read_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, nullable=False)


class LocalizationString(IdMixin, Base):
    """Управление локализацией (ТЗ §10): переопределение строк интерфейса на уровне организации."""

    __tablename__ = "localization_strings"
    __table_args__ = (UniqueConstraint("organization_id", "locale", "key", name="uq_localization_strings_org_locale_key"),)

    organization_id: Mapped[str | None] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=True)
    locale: Mapped[str] = mapped_column(String(8), nullable=False)
    key: Mapped[str] = mapped_column(String(255), nullable=False)
    value: Mapped[str] = mapped_column(Text, nullable=False)
    updated_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, onupdate=_now, nullable=False)


class ConsentRecord(IdMixin, Base):
    """Зафиксированное согласие/уведомление о политике обработки данных (ТЗ §7, §22)."""

    __tablename__ = "consent_records"

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    session_id: Mapped[str | None] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"), nullable=True, index=True)
    notice_version: Mapped[str] = mapped_column(String(64), nullable=False)
    scopes: Mapped[list[Any] | None] = mapped_column(nullable=True)  # camera, mic, screen, biometric
    accepted: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    ip: Mapped[str | None] = mapped_column(String(64), nullable=True)
    user_agent: Mapped[str | None] = mapped_column(String(512), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, nullable=False)


class RetentionRule(IdMixin, TimestampMixin, Base):
    """Retention policy медиа и журналов (ТЗ §10, §16, §21)."""

    __tablename__ = "retention_rules"
    __table_args__ = (UniqueConstraint("organization_id", "target", name="uq_retention_rules_org_target"),)

    organization_id: Mapped[str | None] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=True)
    target: Mapped[str] = mapped_column(String(32), nullable=False)  # evidence|identity_capture|exports|audit|events|notifications
    days: Mapped[int] = mapped_column(Integer, nullable=False)
    keep_confirmed_incidents: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    legal_hold_days: Mapped[int | None] = mapped_column(Integer, nullable=True)
    updated_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    min_quality: Mapped[float | None] = mapped_column(Float, nullable=True)
