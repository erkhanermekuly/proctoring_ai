"""Правила прокторинга экзамена: exams.proctoring_json.

Режим, профиль риска, детекторы, контроль браузера и поведение при потере связи, заданные в
самом экзамене (шаг «Правила прокторинга»). NULL — действует политика организации, как раньше;
уже созданные попытки хранят свой снимок и не меняются.

Revision ID: 20261019_0023
Revises: 20261014_0022
"""

import sqlalchemy as sa
from alembic import op

revision = "20261019_0023"
down_revision = "20261014_0022"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("exams", sa.Column("proctoring_json", sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column("exams", "proctoring_json")
