"""Интеграция с LMS (MOOC): клиенты, версии тестов, студенты, ссылки запуска, outbox итогов.

Модели — app/lms_models.py, логика — app/lms_service.py.

Revision ID: 20261019_0025
Revises: 20261019_0024
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261019_0025"
down_revision = "20261019_0024"
branch_labels = None
depends_on = None


def binary(length: int) -> sa.types.TypeEngine:
    return sa.String(length).with_variant(mysql.VARCHAR(length, collation="utf8mb4_bin"), "mysql")


def upgrade() -> None:
    op.create_table(
        "lms_clients",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("client_key", binary(64), nullable=False),
        sa.Column("secret_encrypted", sa.Text(), nullable=False),
        sa.Column("callback_url", sa.String(1000), nullable=True),
        sa.Column("return_origins_json", sa.JSON(), nullable=False),
        sa.Column("service_user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("last_used_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("client_key", name="uq_lms_clients_client_key"),
    )
    op.create_index("ix_lms_clients_organization_id", "lms_clients", ["organization_id"])

    op.create_table(
        "lms_exam_links",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("client_id", sa.String(36), sa.ForeignKey("lms_clients.id"), nullable=False),
        sa.Column("external_id", binary(255), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("content_hash", binary(64), nullable=False),
        sa.Column("exam_id", sa.String(36), sa.ForeignKey("exams.id"), nullable=False),
        sa.Column("bank_id", sa.String(36), sa.ForeignKey("question_banks.id"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("client_id", "external_id", "version", name="uq_lms_exam_version"),
        sa.UniqueConstraint("exam_id", name="uq_lms_exam_links_exam_id"),
    )
    op.create_index("ix_lms_exam_links_lookup", "lms_exam_links", ["client_id", "external_id"])

    op.create_table(
        "lms_user_links",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("client_id", sa.String(36), sa.ForeignKey("lms_clients.id"), nullable=False),
        sa.Column("external_id", binary(255), nullable=False),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("client_id", "external_id", name="uq_lms_user_external"),
    )
    op.create_index("ix_lms_user_links_user_id", "lms_user_links", ["user_id"])

    op.create_table(
        "lms_launches",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("client_id", sa.String(36), sa.ForeignKey("lms_clients.id"), nullable=False),
        sa.Column("token_hash", binary(64), nullable=False),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column(
            "assignment_id", sa.String(36), sa.ForeignKey("exam_assignments.id"), nullable=False
        ),
        sa.Column(
            "exam_link_id", sa.String(36), sa.ForeignKey("lms_exam_links.id"), nullable=False
        ),
        sa.Column("return_url", sa.String(2000), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("used_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("token_hash", name="uq_lms_launches_token_hash"),
    )
    op.create_index("ix_lms_launches_client_id", "lms_launches", ["client_id"])
    op.create_index("ix_lms_launches_expires_at", "lms_launches", ["expires_at"])

    op.create_table(
        "lms_result_events",
        sa.Column(
            "id",
            sa.BigInteger().with_variant(sa.Integer(), "sqlite"),
            primary_key=True,
            autoincrement=True,
        ),
        sa.Column("event_id", sa.String(36), nullable=False),
        sa.Column("client_id", sa.String(36), sa.ForeignKey("lms_clients.id"), nullable=False),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("fingerprint", binary(64), nullable=False),
        sa.Column("payload_json", sa.JSON(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("attempts", sa.Integer(), nullable=False),
        sa.Column("next_attempt_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_error", sa.String(500), nullable=True),
        sa.Column("delivered_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("event_id", name="uq_lms_result_events_event_id"),
    )
    op.create_index("ix_lms_result_events_due", "lms_result_events", ["status", "next_attempt_at"])
    op.create_index("ix_lms_result_events_session", "lms_result_events", ["session_id", "id"])
    op.create_index("ix_lms_result_events_feed", "lms_result_events", ["client_id", "id"])


def downgrade() -> None:
    op.drop_table("lms_result_events")
    op.drop_table("lms_launches")
    op.drop_table("lms_user_links")
    op.drop_table("lms_exam_links")
    op.drop_table("lms_clients")
