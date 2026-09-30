"""Балл по умолчанию виден студенту сразу после сдачи.

Новые экзамены получают ``results_visibility = IMMEDIATE`` (модель и API уже задают это
значение); здесь меняется только значение по умолчанию столбца для вставок в обход ORM.
Существующие экзамены не меняются: выбор преподавателя сохраняется.

Revision ID: 20261002_0015
Revises: 20261001_0014
"""

import sqlalchemy as sa
from alembic import op

revision = "20261002_0015"
down_revision = "20261001_0014"
branch_labels = None
depends_on = None


def _set_default(value: str) -> None:
    with op.batch_alter_table("exams") as batch:
        batch.alter_column(
            "results_visibility",
            existing_type=sa.String(20),
            existing_nullable=False,
            server_default=value,
        )


def upgrade() -> None:
    _set_default("IMMEDIATE")


def downgrade() -> None:
    _set_default("AFTER_GRADING")
