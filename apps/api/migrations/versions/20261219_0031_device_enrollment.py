"""Device enrollment and local identity confirmations for LOCAL_ONLY attempts."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261219_0031"
down_revision = "20261219_0030"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "device_enrollments",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("public_key", sa.String(255), nullable=False),
        sa.Column("key_fingerprint", sa.String(64), nullable=False),
        sa.Column("model_version", sa.String(32), nullable=False),
        sa.Column("code_hash", sa.String(64), nullable=True),
        sa.Column("code_expires_at", mysql.DATETIME(fsp=6), nullable=True),
        sa.Column("code_attempts", sa.Integer(), nullable=False),
        sa.Column("created_at", mysql.DATETIME(fsp=6), nullable=False),
        sa.Column("confirmed_by", sa.String(36), sa.ForeignKey("users.id"), nullable=True),
        sa.Column("confirmed_at", mysql.DATETIME(fsp=6), nullable=True),
        sa.Column("expires_at", mysql.DATETIME(fsp=6), nullable=True),
        sa.Column("revoked_at", mysql.DATETIME(fsp=6), nullable=True),
    )
    op.create_index(
        "ix_device_enrollments_organization_id", "device_enrollments", ["organization_id"]
    )
    op.create_index(
        "ix_device_enrollments_user_status", "device_enrollments", ["user_id", "status"]
    )
    op.create_index("ix_device_enrollments_fingerprint", "device_enrollments", ["key_fingerprint"])
    op.create_table(
        "local_identity_confirmations",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("method", sa.String(20), nullable=False),
        sa.Column(
            "enrollment_id", sa.String(36), sa.ForeignKey("device_enrollments.id"), nullable=True
        ),
        sa.Column("confirmed_by", sa.String(36), sa.ForeignKey("users.id"), nullable=True),
        sa.Column("created_at", mysql.DATETIME(fsp=6), nullable=False),
    )
    op.create_index(
        "ix_local_identity_confirmations_organization_id",
        "local_identity_confirmations",
        ["organization_id"],
    )
    op.create_index(
        "ix_local_identity_confirmations_session_id",
        "local_identity_confirmations",
        ["session_id"],
    )


def downgrade():
    op.drop_table("local_identity_confirmations")
    op.drop_table("device_enrollments")
