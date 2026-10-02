"""Экзамен «по предмету» и ИИ-генерация вопросов банка.

- ``exams.question_bank_id``: экзамен берёт все активные вопросы банка (новые вопросы банка
  добавляются в экзамен автоматически), каждой попытке — случайные ``questions_per_attempt``.
- ``question_generation_jobs``: задания ИИ-генерации вопросов в банк по теме.

Revision ID: 20261005_0018
Revises: 20261004_0017
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261005_0018"
down_revision = "20261004_0017"
branch_labels = None
depends_on = None


def dt() -> sa.types.TypeEngine:
    return sa.DateTime(timezone=True).with_variant(mysql.DATETIME(fsp=6), "mysql")


def upgrade() -> None:
    # batch mode: на SQLite колонка с внешним ключом добавляется copy-and-move, на MySQL —
    # обычным ALTER TABLE.
    with op.batch_alter_table("exams") as batch:
        batch.add_column(
            sa.Column(
                "question_bank_id",
                sa.String(36),
                sa.ForeignKey("question_banks.id", name="fk_exams_question_bank_id"),
                nullable=True,
            )
        )
        batch.create_index("ix_exams_question_bank_id", ["question_bank_id"])
    op.create_table(
        "question_generation_jobs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("bank_id", sa.String(36), sa.ForeignKey("question_banks.id"), nullable=False),
        sa.Column("topic", sa.String(500), nullable=False),
        sa.Column("language", sa.String(8), nullable=False),
        sa.Column("requested", sa.Integer(), nullable=False),
        sa.Column("created_count", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("created_at", dt(), nullable=False),
        sa.Column("updated_at", dt(), nullable=False),
        sa.Column("finished_at", dt(), nullable=True),
    )
    op.create_index(
        "ix_question_generation_jobs_organization_id",
        "question_generation_jobs",
        ["organization_id"],
    )
    op.create_index("ix_question_generation_jobs_bank_id", "question_generation_jobs", ["bank_id"])
    op.create_index("ix_question_generation_jobs_status", "question_generation_jobs", ["status"])


def downgrade() -> None:
    op.drop_index("ix_question_generation_jobs_status", table_name="question_generation_jobs")
    op.drop_index("ix_question_generation_jobs_bank_id", table_name="question_generation_jobs")
    op.drop_index(
        "ix_question_generation_jobs_organization_id", table_name="question_generation_jobs"
    )
    op.drop_table("question_generation_jobs")
    with op.batch_alter_table("exams") as batch:
        batch.drop_index("ix_exams_question_bank_id")
        batch.drop_constraint("fk_exams_question_bank_id", type_="foreignkey")
        batch.drop_column("question_bank_id")
