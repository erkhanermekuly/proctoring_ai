"""События, инциденты, review, evidence-файлы, риск, сообщения, апелляции (ТЗ §13–§16, §20, §21)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import BigInteger, Boolean, Enum, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from ..core.db import Base, IdMixin, TimestampMixin, UTCDateTime
from ..core.states import AppealStatus, IncidentStatus, MediaStatus


def _now() -> datetime:
    from ..core.time import utcnow

    return utcnow()


class ProctoringEvent(IdMixin, Base):
    """Минимальные поля по ТЗ §20 + sequence_no/client_event_id для идемпотентности (ТЗ §23)."""

    __tablename__ = "proctoring_events"
    __table_args__ = (
        UniqueConstraint("session_id", "client_event_id", name="uq_proctoring_events_session_client_event"),
        Index("ix_proctoring_events_session_started", "session_id", "started_at"),
        Index("ix_proctoring_events_type_started", "event_type", "started_at"),
    )

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"), nullable=False)
    event_type: Mapped[str] = mapped_column(String(48), nullable=False)
    source: Mapped[str] = mapped_column(String(24), nullable=False)  # client_ai|client_browser|client_sensor|server|proctor
    detector: Mapped[str | None] = mapped_column(String(48), nullable=True)
    started_at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    ended_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    confidence: Mapped[float] = mapped_column(Float, default=1.0, nullable=False)
    quality_score: Mapped[float] = mapped_column(Float, default=1.0, nullable=False)
    severity: Mapped[str] = mapped_column(String(16), nullable=False)  # low|medium|high
    severity_score: Mapped[int | None] = mapped_column(Integer, nullable=True)  # вес OpenProctorAI, считает сервер (ADR-022); технические — 0
    is_technical: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    model_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    payload_json: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    incident_id: Mapped[str | None] = mapped_column(ForeignKey("incidents.id", ondelete="SET NULL"), nullable=True, index=True)
    client_event_id: Mapped[str] = mapped_column(String(64), nullable=False)
    sequence_no: Mapped[int] = mapped_column(BigInteger, default=0, nullable=False)
    client_received_offset_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)  # сдвиг часов клиента
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, nullable=False)
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)  # проктор для PROCTOR_MANUAL


class Incident(IdMixin, TimestampMixin, Base):
    """Инцидент = группа близких событий; lifecycle по ТЗ §35."""

    __tablename__ = "incidents"
    __table_args__ = (
        Index("ix_incidents_session_status", "session_id", "status"),
        Index("ix_incidents_org_status", "organization_id", "status"),
    )

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"), nullable=False)
    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id", ondelete="CASCADE"), nullable=False, index=True)
    incident_type: Mapped[str] = mapped_column(String(48), nullable=False)  # primary event_type
    family: Mapped[str | None] = mapped_column(String(32), nullable=True)
    status: Mapped[IncidentStatus] = mapped_column(
        Enum(IncidentStatus, native_enum=False, length=24, values_callable=lambda x: [i.value for i in x]),
        default=IncidentStatus.NEW, nullable=False,
    )
    severity: Mapped[str] = mapped_column(String(16), nullable=False)
    base_severity: Mapped[str | None] = mapped_column(String(16), nullable=True)
    is_technical: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    escalated: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    started_at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    ended_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    summary: Mapped[str | None] = mapped_column(Text, nullable=True)
    factors: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)  # contributing signals (объяснимость)
    risk_contribution: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    max_confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    mean_quality: Mapped[float | None] = mapped_column(Float, nullable=True)
    created_by: Mapped[str | None] = mapped_column(String(36), nullable=True)  # None = AI/auto, иначе проктор
    source: Mapped[str] = mapped_column(String(16), default="auto", nullable=False)  # auto|manual
    escalated_to: Mapped[str | None] = mapped_column(String(16), nullable=True)  # teacher|committee
    escalated_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    escalated_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    last_decision: Mapped[str | None] = mapped_column(String(16), nullable=True)
    last_reviewed_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    evidence_expected: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    group_key: Mapped[str | None] = mapped_column(String(64), nullable=True)  # ключ авто-группировки

    events: Mapped[list[IncidentEvent]] = relationship(back_populates="incident", cascade="all, delete-orphan")
    reviews: Mapped[list[IncidentReview]] = relationship(back_populates="incident", cascade="all, delete-orphan", order_by="IncidentReview.created_at")
    media: Mapped[list[MediaFile]] = relationship(back_populates="incident")


class IncidentEvent(IdMixin, Base):
    __tablename__ = "incident_events"
    __table_args__ = (UniqueConstraint("incident_id", "event_id", name="uq_incident_events_incident_event"),)

    incident_id: Mapped[str] = mapped_column(ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True)
    event_id: Mapped[str] = mapped_column(ForeignKey("proctoring_events.id", ondelete="CASCADE"), nullable=False, index=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, nullable=False)

    incident: Mapped[Incident] = relationship(back_populates="events")
    event: Mapped[ProctoringEvent] = relationship(lazy="joined")


class IncidentReview(IdMixin, Base):
    """Append-only история review; исходная запись не изменяется (ТЗ §9, §28)."""

    __tablename__ = "incident_reviews"

    incident_id: Mapped[str] = mapped_column(ForeignKey("incidents.id", ondelete="CASCADE"), nullable=False, index=True)
    reviewer_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"), nullable=False, index=True)
    reviewer_role: Mapped[str | None] = mapped_column(String(32), nullable=True)
    decision: Mapped[str] = mapped_column(String(16), nullable=False)  # CONFIRMED|REJECTED|INCONCLUSIVE|ESCALATED|RESOLVED
    previous_status: Mapped[str] = mapped_column(String(24), nullable=False)
    new_status: Mapped[str] = mapped_column(String(24), nullable=False)
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    severity_override: Mapped[str | None] = mapped_column(String(16), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, nullable=False)

    incident: Mapped[Incident] = relationship(back_populates="reviews")


class MediaFile(IdMixin, TimestampMixin, Base):
    """Метаданные объекта MinIO (ТЗ §16, §20, §21): SHA-256, codec, duration, size, timestamps."""

    __tablename__ = "media_files"
    __table_args__ = (Index("ix_media_files_session_kind", "session_id", "media_kind"),)

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    exam_id: Mapped[str | None] = mapped_column(ForeignKey("exams.id", ondelete="SET NULL"), nullable=True)
    session_id: Mapped[str | None] = mapped_column(ForeignKey("exam_sessions.id", ondelete="SET NULL"), nullable=True)
    incident_id: Mapped[str | None] = mapped_column(ForeignKey("incidents.id", ondelete="SET NULL"), nullable=True, index=True)
    owner_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    media_kind: Mapped[str] = mapped_column(String(24), nullable=False)  # evidence_video|evidence_audio|screen_clip|identity_capture|avatar|export|question_asset|answer_file
    bucket: Mapped[str] = mapped_column(String(64), nullable=False)
    object_key: Mapped[str] = mapped_column(String(512), nullable=False, unique=True)
    content_type: Mapped[str | None] = mapped_column(String(128), nullable=True)
    codec: Mapped[str | None] = mapped_column(String(64), nullable=True)
    duration_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    size_bytes: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    sha256: Mapped[str | None] = mapped_column(String(64), nullable=True)
    sha256_verified: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    started_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)  # начало клипа (с pre-roll)
    ended_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    trigger_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)  # момент события-триггера
    pre_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)
    post_seconds: Mapped[float | None] = mapped_column(Float, nullable=True)
    status: Mapped[MediaStatus] = mapped_column(
        Enum(MediaStatus, native_enum=False, length=16, values_callable=lambda x: [i.value for i in x]),
        default=MediaStatus.PENDING, nullable=False, index=True,
    )
    encrypted_client_side: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    sse: Mapped[str | None] = mapped_column(String(16), nullable=True)  # server-side encryption
    retention_until: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True, index=True)
    legal_hold: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)  # Object Lock/WORM
    uploaded_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    deleted_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    upload_attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    meta: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)

    incident: Mapped[Incident | None] = relationship(back_populates="media")


class RiskSnapshot(IdMixin, Base):
    __tablename__ = "risk_snapshots"
    __table_args__ = (Index("ix_risk_snapshots_session_at", "session_id", "at"),)

    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"), nullable=False)
    at: Mapped[datetime] = mapped_column(UTCDateTime, nullable=False)
    score: Mapped[float] = mapped_column(Float, nullable=False)
    raw_score: Mapped[float] = mapped_column(Float, nullable=False)
    level: Mapped[str] = mapped_column(String(16), nullable=False)
    technical_score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    contributions: Mapped[list[Any] | None] = mapped_column(nullable=True)
    interactions: Mapped[list[Any] | None] = mapped_column(nullable=True)
    profile_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    rule_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    source: Mapped[str] = mapped_column(String(16), default="server", nullable=False)  # server|client


class SessionRisk(IdMixin, Base):
    __tablename__ = "session_risk"

    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"), nullable=False, unique=True)
    score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    peak_score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    level: Mapped[str] = mapped_column(String(16), default="low", nullable=False)
    academic_score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    technical_score: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    top_factors: Mapped[list[Any] | None] = mapped_column(nullable=True)
    incident_counts: Mapped[dict[str, Any] | None] = mapped_column(nullable=True)
    confirmed_incidents: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    rejected_incidents: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    profile_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    rule_version: Mapped[str | None] = mapped_column(String(64), nullable=True)
    updated_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, onupdate=_now, nullable=False)


class SessionMessage(IdMixin, Base):
    """Сообщения проктора студенту (ТЗ §9) — нейтральные формулировки (ТЗ §27)."""

    __tablename__ = "session_messages"

    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"), nullable=False, index=True)
    sender_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    sender_role: Mapped[str | None] = mapped_column(String(32), nullable=True)
    kind: Mapped[str] = mapped_column(String(16), default="warning", nullable=False)  # warning|info|system
    text: Mapped[str] = mapped_column(Text, nullable=False)
    locale: Mapped[str | None] = mapped_column(String(8), nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=_now, nullable=False)
    delivered_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    read_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class Appeal(IdMixin, TimestampMixin, Base):
    __tablename__ = "appeals"

    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id", ondelete="CASCADE"), nullable=False, index=True)
    incident_id: Mapped[str | None] = mapped_column(ForeignKey("incidents.id", ondelete="SET NULL"), nullable=True)
    student_id: Mapped[str] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    reason: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[AppealStatus] = mapped_column(
        Enum(AppealStatus, native_enum=False, length=16, values_callable=lambda x: [i.value for i in x]),
        default=AppealStatus.SUBMITTED, nullable=False, index=True,
    )
    decision_comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    decided_by: Mapped[str | None] = mapped_column(String(36), nullable=True)
    decided_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    attachments: Mapped[list[Any] | None] = mapped_column(nullable=True)
