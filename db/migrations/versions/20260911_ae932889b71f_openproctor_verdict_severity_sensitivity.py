"""openproctor verdict severity sensitivity

Логика OpenProctorAI (ADR-022): severity_score события (вычисляет сервер), авто-вердикт и ai_summary сессии,
решение человека «Засчитать»/«Аннулировать» (verdict_override + причина, автор, время), секция чувствительности
детекторов в политике. Lifecycle сессии (ТЗ §35, states.json) не меняется — вместо статуса flagged поле verdict.
Все новые колонки nullable: существующие строки остаются валидными, severity_score NULL для старых событий
вычисляется на лету (services/risk.severity_of).

Revision ID: ae932889b71f
Revises: 2b0d07dceea9
Create Date: 2026-09-11 04:54:02.025734+00:00
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'ae932889b71f'
down_revision = '2b0d07dceea9'
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table('exam_sessions', schema=None) as batch_op:
        batch_op.add_column(sa.Column('verdict', sa.String(length=16), nullable=True))
        batch_op.add_column(sa.Column('ai_summary', sa.JSON(), nullable=True))
        batch_op.add_column(sa.Column('verdict_override', sa.String(length=16), nullable=True))
        batch_op.add_column(sa.Column('override_reason', sa.Text(), nullable=True))
        batch_op.add_column(sa.Column('override_by', sa.String(length=36), nullable=True))
        batch_op.add_column(sa.Column('override_at', sa.DateTime(), nullable=True))
        batch_op.create_foreign_key(batch_op.f('fk_exam_sessions_override_by_users'), 'users', ['override_by'], ['id'], ondelete='SET NULL')

    with op.batch_alter_table('proctoring_events', schema=None) as batch_op:
        batch_op.add_column(sa.Column('severity_score', sa.Integer(), nullable=True))

    with op.batch_alter_table('proctoring_policies', schema=None) as batch_op:
        batch_op.add_column(sa.Column('sensitivity', sa.JSON(), nullable=True))


def downgrade() -> None:
    # MySQL: сначала внешний ключ (его индекс удаляется вместе с колонкой), затем колонки
    with op.batch_alter_table('proctoring_policies', schema=None) as batch_op:
        batch_op.drop_column('sensitivity')

    with op.batch_alter_table('proctoring_events', schema=None) as batch_op:
        batch_op.drop_column('severity_score')

    with op.batch_alter_table('exam_sessions', schema=None) as batch_op:
        batch_op.drop_constraint(batch_op.f('fk_exam_sessions_override_by_users'), type_='foreignkey')
        batch_op.drop_column('override_at')
        batch_op.drop_column('override_by')
        batch_op.drop_column('override_reason')
        batch_op.drop_column('verdict_override')
        batch_op.drop_column('ai_summary')
        batch_op.drop_column('verdict')
