"""Normalized proctoring event ingestion."""

import sqlalchemy as sa
from alembic import op

revision = "20260820_0005"
down_revision = "20260820_0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "proctoring_events",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("sequence_number", sa.Integer(), nullable=False),
        sa.Column("event_type", sa.String(64), nullable=False),
        sa.Column("source", sa.String(32), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ended_at", sa.DateTime(timezone=True)),
        sa.Column("confidence", sa.Numeric(5, 4)),
        sa.Column("quality_score", sa.Numeric(5, 4)),
        sa.Column("severity", sa.String(20), nullable=False),
        sa.Column("model_version", sa.String(100)),
        sa.Column("payload_json", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("session_id", "sequence_number", name="uq_event_session_sequence"),
    )
    op.create_index(
        "ix_proctoring_events_organization_id", "proctoring_events", ["organization_id"]
    )
    op.create_index("ix_proctoring_events_session_id", "proctoring_events", ["session_id"])
    op.create_index("ix_events_session_started", "proctoring_events", ["session_id", "started_at"])


def downgrade() -> None:
    op.drop_table("proctoring_events")
