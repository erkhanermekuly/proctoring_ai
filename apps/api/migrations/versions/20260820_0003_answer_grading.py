"""Automatic and manual answer grading fields."""

import sqlalchemy as sa
from alembic import op

revision = "20260820_0003"
down_revision = "20260820_0002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("exam_sessions", sa.Column("score_earned", sa.Numeric(10, 2), nullable=True))
    op.add_column("exam_sessions", sa.Column("score_possible", sa.Numeric(10, 2), nullable=True))
    op.add_column("exam_sessions", sa.Column("grading_status", sa.String(24), nullable=True))
    op.add_column("student_answers", sa.Column("is_correct", sa.Boolean(), nullable=True))
    op.add_column("student_answers", sa.Column("awarded_points", sa.Numeric(8, 2), nullable=True))
    op.add_column(
        "student_answers",
        sa.Column(
            "requires_manual_grading",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
    )
    op.add_column("student_answers", sa.Column("graded_at", sa.DateTime(timezone=True)))
    # batch mode: на SQLite добавление колонки с внешним ключом требует copy-and-move,
    # на MySQL выполняется обычный ALTER TABLE.
    with op.batch_alter_table("student_answers") as batch:
        batch.add_column(
            sa.Column(
                "graded_by",
                sa.String(36),
                sa.ForeignKey("users.id", name="fk_student_answers_graded_by_users"),
                nullable=True,
            )
        )


def downgrade() -> None:
    with op.batch_alter_table("student_answers") as batch:
        batch.drop_constraint("fk_student_answers_graded_by_users", type_="foreignkey")
        batch.drop_column("graded_by")
    op.drop_column("student_answers", "graded_at")
    op.drop_column("student_answers", "requires_manual_grading")
    op.drop_column("student_answers", "awarded_points")
    op.drop_column("student_answers", "is_correct")
    op.drop_column("exam_sessions", "grading_status")
    op.drop_column("exam_sessions", "score_possible")
    op.drop_column("exam_sessions", "score_earned")
