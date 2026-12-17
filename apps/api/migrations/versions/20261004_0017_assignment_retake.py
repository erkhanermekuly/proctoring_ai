"""Повторный доступ к экзамену для студентов, которые уже прошли его.

- ``exam_assignments.extra_attempts``: попытки сверх ``exams.max_attempts``, выданные
  преподавателем (новая попытка с чистыми ответами; прежние остаются в истории).
- ``exam_assignments.access_until``: личный срок доступа, если окно экзамена уже закрыто.

Revision ID: 20261004_0017
Revises: 20261003_0016
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261004_0017"
down_revision = "20261003_0016"
branch_labels = None
depends_on = None


def dt() -> sa.types.TypeEngine:
    return sa.DateTime(timezone=True).with_variant(mysql.DATETIME(fsp=6), "mysql")


def upgrade() -> None:
    op.add_column(
        "exam_assignments",
        sa.Column("extra_attempts", sa.Integer(), nullable=False, server_default="0"),
    )
    op.add_column("exam_assignments", sa.Column("access_until", dt(), nullable=True))


def downgrade() -> None:
    op.drop_column("exam_assignments", "access_until")
    op.drop_column("exam_assignments", "extra_attempts")
