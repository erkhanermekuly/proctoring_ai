"""Server identity check of HYBRID_IDENTITY attempts (ADR-013, HYB-02).

``hybrid_identity_attempts``: one-time challenges and outcomes, no images or features.
``face_references.source``: approved source of a reference; existing rows stay NULL
(self-capture), so no existing reference becomes valid for HYBRID admission.
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261221_0032"
down_revision = "20261219_0031"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("face_references", sa.Column("source", sa.String(32), nullable=True))
    op.create_table(
        "hybrid_identity_attempts",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("challenge_hash", sa.String(64), nullable=False),
        sa.Column("policy_version", sa.String(32), nullable=False),
        sa.Column("created_at", mysql.DATETIME(fsp=6), nullable=False),
        sa.Column("expires_at", mysql.DATETIME(fsp=6), nullable=False),
        sa.Column("used_at", mysql.DATETIME(fsp=6), nullable=True),
        sa.Column("outcome", sa.String(20), nullable=True),
        sa.Column("reason", sa.String(40), nullable=True),
        sa.Column("algorithm_version", sa.String(100), nullable=True),
        sa.Column("pad_version", sa.String(100), nullable=True),
        sa.Column("admitted_session_id", sa.String(36), nullable=True),
        sa.UniqueConstraint("challenge_hash"),
        sa.UniqueConstraint("admitted_session_id"),
    )
    op.create_index(
        "ix_hybrid_identity_attempts_organization_id",
        "hybrid_identity_attempts",
        ["organization_id"],
    )
    op.create_index(
        "ix_hybrid_identity_attempts_session",
        "hybrid_identity_attempts",
        ["session_id", "created_at"],
    )


def downgrade():
    op.drop_table("hybrid_identity_attempts")
    op.drop_column("face_references", "source")
