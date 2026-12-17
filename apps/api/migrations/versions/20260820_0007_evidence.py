"""Private evidence metadata with integrity and retention."""

import sqlalchemy as sa
from alembic import op

revision = "20260820_0007"
down_revision = "20260820_0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "evidence_artifacts",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("idempotency_key", sa.String(64), nullable=False),
        sa.Column("object_key", sa.String(512), nullable=False, unique=True),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("media_type", sa.String(100), nullable=False),
        sa.Column("codec", sa.String(50), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("duration_ms", sa.Integer(), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("trigger_event_ids", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("uploaded_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("session_id", "idempotency_key", name="uq_evidence_idempotency"),
    )
    op.create_index(
        "ix_evidence_artifacts_organization_id", "evidence_artifacts", ["organization_id"]
    )
    op.create_index("ix_evidence_artifacts_session_id", "evidence_artifacts", ["session_id"])
    op.create_index(
        "ix_evidence_org_session", "evidence_artifacts", ["organization_id", "session_id"]
    )
    op.create_index("ix_evidence_retention", "evidence_artifacts", ["status", "expires_at"])


def downgrade() -> None:
    op.drop_table("evidence_artifacts")
