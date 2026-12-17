"""Вопросы, созданные заданием ИИ-генерации: question_generation_jobs.question_ids_json.

Список id вопросов по порядку создания; экзамен без предмета добавляет их к себе по мере
готовности прямо из мастера. У прежних заданий поле пустое (NULL).

Revision ID: 20261019_0024
Revises: 20261019_0023
"""

import sqlalchemy as sa
from alembic import op

revision = "20261019_0024"
down_revision = "20261019_0023"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "question_generation_jobs", sa.Column("question_ids_json", sa.JSON(), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("question_generation_jobs", "question_ids_json")
