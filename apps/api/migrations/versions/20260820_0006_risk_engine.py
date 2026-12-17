"""Explainable session risk and immutable snapshots."""

import sqlalchemy as sa
from alembic import op

revision = "20260820_0006"
down_revision = "20260820_0005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "session_risk",
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("score", sa.Numeric(5, 4), nullable=False),
        sa.Column("academic_raw", sa.Numeric(5, 4), nullable=False),
        sa.Column("profile", sa.String(20), nullable=False),
        sa.Column("rule_version", sa.String(100), nullable=False),
        sa.Column("factors_json", sa.JSON(), nullable=False),
        sa.Column("technical_json", sa.JSON(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_session_risk_organization_id", "session_risk", ["organization_id"])
    op.create_table(
        "risk_snapshots",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("score", sa.Numeric(5, 4), nullable=False),
        sa.Column("academic_raw", sa.Numeric(5, 4), nullable=False),
        sa.Column("profile", sa.String(20), nullable=False),
        sa.Column("rule_version", sa.String(100), nullable=False),
        sa.Column("factors_json", sa.JSON(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_risk_snapshots_session_id", "risk_snapshots", ["session_id"])


def downgrade() -> None:
    op.drop_table("risk_snapshots")
    op.drop_table("session_risk")
