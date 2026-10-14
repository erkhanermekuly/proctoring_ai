"""Срок действия временного пароля: users.temporary_password_expires_at.

Задаётся при выдаче временного пароля (создание, импорт, сброс), очищается при смене пароля.
Уже выданным временным паролям срок не назначается (NULL — бессрочно), чтобы обновление не
заблокировало студентов, ещё не успевших войти.

Revision ID: 20261014_0022
Revises: 20261008_0021
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261014_0022"
down_revision = "20261008_0021"
branch_labels = None
depends_on = None


def dt() -> sa.types.TypeEngine:
    return sa.DateTime(timezone=True).with_variant(mysql.DATETIME(fsp=6), "mysql")


def upgrade() -> None:
    op.add_column("users", sa.Column("temporary_password_expires_at", dt(), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "temporary_password_expires_at")
