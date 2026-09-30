"""Consent, system check and session lifecycle."""

import sqlalchemy as sa
from alembic import op

revision = "20260820_0004"
down_revision = "20260820_0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    fields = (
        ("requires_camera", True),
        ("requires_microphone", True),
        ("requires_screen_share", False),
        ("requires_identity_check", False),
    )
    for name, default in fields:
        op.add_column(
            "exams",
            sa.Column(
                name,
                sa.Boolean(),
                nullable=False,
                server_default=sa.true() if default else sa.false(),
            ),
        )
    op.add_column(
        "exams", sa.Column("consent_version", sa.String(64), nullable=False, server_default="1.0")
    )
    op.add_column("exam_sessions", sa.Column("policy_snapshot", sa.JSON()))
    op.add_column("exam_sessions", sa.Column("last_heartbeat_at", sa.DateTime(timezone=True)))
    op.create_table(
        "session_consents",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), unique=True),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("policy_version", sa.String(64), nullable=False),
        sa.Column("accepted_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        "system_checks",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("passed", sa.Boolean(), nullable=False),
        sa.Column("results_json", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_system_checks_session_id", "system_checks", ["session_id"])


def downgrade() -> None:
    op.drop_table("system_checks")
    op.drop_table("session_consents")
    op.drop_column("exam_sessions", "last_heartbeat_at")
    op.drop_column("exam_sessions", "policy_snapshot")
    for name in (
        "consent_version",
        "requires_identity_check",
        "requires_screen_share",
        "requires_microphone",
        "requires_camera",
    ):
        op.drop_column("exams", name)
