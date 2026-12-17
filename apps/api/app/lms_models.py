"""Таблицы интеграции с LMS (MOOC): клиент, связи тестов и студентов, ссылки запуска, outbox.

LMS отправляет тест (``lms_exam_links`` — версия экзамена на каждый новый состав вопросов),
запрашивает одноразовую ссылку запуска для студента (``lms_launches``) и получает результат
попытки подписанным запросом из outbox (``lms_result_events``). Подробности — app/lms_service.py.
"""

from datetime import datetime
from typing import Any

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base, binary_string, uuid_str
from app.timeutils import UTCDateTime, utc_now


class LmsDeliveryStatus:
    PENDING = "PENDING"
    DELIVERED = "DELIVERED"
    FAILED = "FAILED"


class LmsClient(Base):
    """Подключённая LMS. Запросы подписываются HMAC общим секретом (хранится зашифрованным)."""

    __tablename__ = "lms_clients"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    organization_id: Mapped[str] = mapped_column(ForeignKey("organizations.id"), index=True)
    name: Mapped[str] = mapped_column(String(255))
    # Открытый идентификатор клиента в заголовке X-LMS-Client.
    client_key: Mapped[str] = mapped_column(binary_string(64), unique=True)
    secret_encrypted: Mapped[str] = mapped_column(Text)
    # Куда отправлять результаты попыток (POST, подписанный тем же секретом); NULL — только pull.
    callback_url: Mapped[str | None] = mapped_column(String(1000), nullable=True)
    # Origin'ы, на которые разрешено возвращать студента после экзамена (return_url).
    return_origins_json: Mapped[list[str]] = mapped_column(JSON, default=list)
    # Служебный пользователь — автор банков и экзаменов, созданных интеграцией.
    service_user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
    last_used_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)


class LmsExamLink(Base):
    """Тест LMS → экзамен. Новый состав вопросов — новая версия (опубликованный экзамен
    не меняется); прежние версии архивируются, когда в них не остаётся открытых попыток."""

    __tablename__ = "lms_exam_links"
    __table_args__ = (
        UniqueConstraint("client_id", "external_id", "version", name="uq_lms_exam_version"),
        Index("ix_lms_exam_links_lookup", "client_id", "external_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    client_id: Mapped[str] = mapped_column(ForeignKey("lms_clients.id"))
    external_id: Mapped[str] = mapped_column(binary_string(255))
    version: Mapped[int] = mapped_column(Integer)
    content_hash: Mapped[str] = mapped_column(binary_string(64))
    exam_id: Mapped[str] = mapped_column(ForeignKey("exams.id"), unique=True)
    bank_id: Mapped[str] = mapped_column(ForeignKey("question_banks.id"))
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class LmsUserLink(Base):
    """Пользователь LMS → студент прокторинга (по внешнему id; e-mail может меняться)."""

    __tablename__ = "lms_user_links"
    __table_args__ = (UniqueConstraint("client_id", "external_id", name="uq_lms_user_external"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    client_id: Mapped[str] = mapped_column(ForeignKey("lms_clients.id"))
    external_id: Mapped[str] = mapped_column(binary_string(255))
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), index=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class LmsLaunch(Base):
    """Одноразовая ссылка запуска: хранится только SHA-256 токена, живёт минуты."""

    __tablename__ = "lms_launches"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    client_id: Mapped[str] = mapped_column(ForeignKey("lms_clients.id"), index=True)
    token_hash: Mapped[str] = mapped_column(binary_string(64), unique=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"))
    assignment_id: Mapped[str] = mapped_column(ForeignKey("exam_assignments.id"))
    exam_link_id: Mapped[str] = mapped_column(ForeignKey("lms_exam_links.id"))
    return_url: Mapped[str | None] = mapped_column(String(2000), nullable=True)
    expires_at: Mapped[datetime] = mapped_column(UTCDateTime, index=True)
    used_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)


class LmsResultEvent(Base):
    """Outbox результатов: новое событие на каждое изменение итога попытки (сдача, оценка,
    завершение проктором, переоткрытие). ``id`` — возрастающий курсор для pull."""

    __tablename__ = "lms_result_events"
    __table_args__ = (
        Index("ix_lms_result_events_due", "status", "next_attempt_at"),
        Index("ix_lms_result_events_session", "session_id", "id"),
        Index("ix_lms_result_events_feed", "client_id", "id"),
    )

    id: Mapped[int] = mapped_column(
        BigInteger().with_variant(Integer, "sqlite"), primary_key=True, autoincrement=True
    )
    event_id: Mapped[str] = mapped_column(String(36), unique=True, default=uuid_str)
    client_id: Mapped[str] = mapped_column(ForeignKey("lms_clients.id"))
    session_id: Mapped[str] = mapped_column(ForeignKey("exam_sessions.id"))
    fingerprint: Mapped[str] = mapped_column(binary_string(64))
    payload_json: Mapped[dict[str, Any]] = mapped_column(JSON)
    status: Mapped[str] = mapped_column(String(16), default=LmsDeliveryStatus.PENDING)
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    last_error: Mapped[str | None] = mapped_column(String(500), nullable=True)
    delivered_at: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
