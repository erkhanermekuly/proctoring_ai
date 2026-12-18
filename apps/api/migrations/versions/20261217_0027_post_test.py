"""Keep private, ungraded follow-ups separate from exams and question banks."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261217_0027"
down_revision = "20261217_0026"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "post_test_rounds",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "session_id",
            sa.String(36),
            sa.ForeignKey("exam_sessions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("submitted_at", mysql.DATETIME(fsp=6), nullable=False),
        sa.Column("state", sa.String(12), nullable=False),
        sa.Column("available_at", mysql.DATETIME(fsp=6), nullable=False),
        sa.Column("attempts", sa.Integer, nullable=False),
        sa.Column("language", sa.String(2), nullable=False),
        sa.Column("questions", sa.JSON, nullable=False),
        sa.Column("answers", sa.JSON, nullable=False),
        sa.UniqueConstraint("session_id", "submitted_at", name="uq_post_test_submission"),
    )
    op.create_index("ix_post_test_queue", "post_test_rounds", ["state", "available_at"])


def downgrade():
    op.drop_table("post_test_rounds")
