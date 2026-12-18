from datetime import datetime

from sqlalchemy import JSON, ForeignKey, Index, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.models import Base, binary_string, uuid_str
from app.timeutils import UTCDateTime, utc_now


class Protocol(Base):
    __tablename__ = "study_protocols"
    __table_args__ = (UniqueConstraint("org", "revision", name="uq_study_revision"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    org: Mapped[str] = mapped_column(ForeignKey("organizations.id"))
    revision: Mapped[int]
    version: Mapped[int]
    state: Mapped[str] = mapped_column(String(16))
    owner: Mapped[str] = mapped_column(ForeignKey("users.id"))
    manifest: Mapped[dict] = mapped_column(JSON)
    reviews: Mapped[list] = mapped_column(JSON)
    fingerprint: Mapped[str] = mapped_column(String(64))


class Participation(Base):
    __tablename__ = "study_participations"
    __table_args__ = (UniqueConstraint("protocol", "student", name="uq_study_person"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    protocol: Mapped[str] = mapped_column(ForeignKey("study_protocols.id"))
    student: Mapped[str] = mapped_column(ForeignKey("users.id"))
    session_id: Mapped[str | None] = mapped_column(ForeignKey("exam_sessions.id"))
    version: Mapped[int]
    state: Mapped[str] = mapped_column(String(24))
    data: Mapped[dict] = mapped_column(JSON)


class CommandRecord(Base):
    __tablename__ = "study_commands"
    __table_args__ = (UniqueConstraint("org", "actor", "token", name="uq_study_command"),)
    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    org: Mapped[str] = mapped_column(ForeignKey("organizations.id"))
    actor: Mapped[str] = mapped_column(ForeignKey("users.id"))
    token: Mapped[str] = mapped_column(binary_string(64))
    fingerprint: Mapped[str] = mapped_column(String(64))
    receipt: Mapped[dict] = mapped_column(JSON)


class AgentRun(Base):
    """Versions and checked outputs only. No prompts, transcripts or biometrics."""

    __tablename__ = "agent_runs"
    __table_args__ = (
        Index("ix_agent_scope", "org", "scope_id", "agent_id"),
        Index("ix_agent_queue", "status", "lease", "created_at"),
    )
    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=uuid_str)
    org: Mapped[str] = mapped_column(ForeignKey("organizations.id"))
    scope_id: Mapped[str] = mapped_column(String(36))
    agent_id: Mapped[str] = mapped_column(String(3))
    actor: Mapped[str] = mapped_column(ForeignKey("users.id"))
    status: Mapped[str] = mapped_column(String(24))
    failure: Mapped[str | None] = mapped_column(String(48))
    model_version: Mapped[str] = mapped_column(String(48))
    prompt_version: Mapped[str] = mapped_column(String(32))
    schema_version: Mapped[str] = mapped_column(String(32))
    duration_ms: Mapped[int]
    result: Mapped[dict] = mapped_column(JSON)
    lease: Mapped[datetime | None] = mapped_column(UTCDateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(UTCDateTime, default=utc_now)
