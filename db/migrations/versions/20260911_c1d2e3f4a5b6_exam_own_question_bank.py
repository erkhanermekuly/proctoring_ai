"""exam own question bank

Вопросы создаются прямо на вкладке «Вопросы» экзамена: у экзамена появляется собственный банк
(`question_banks.exam_id`), в который они сохраняются, и секция «Вопросы», куда они сразу добавляются.
Банки и секции остаются для случайной выборки и повторного использования (ТЗ §8, §11). Колонка nullable —
существующие банки не меняются.

Revision ID: c1d2e3f4a5b6
Revises: ae932889b71f
Create Date: 2026-09-11 07:00:00.000000+00:00
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'c1d2e3f4a5b6'
down_revision = 'ae932889b71f'
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table('question_banks', schema=None) as batch_op:
        batch_op.add_column(sa.Column('exam_id', sa.String(length=36), nullable=True))
        batch_op.create_index(batch_op.f('ix_question_banks_exam_id'), ['exam_id'], unique=False)
        batch_op.create_foreign_key(batch_op.f('fk_question_banks_exam_id_exams'), 'exams', ['exam_id'], ['id'], ondelete='SET NULL')


def downgrade() -> None:
    with op.batch_alter_table('question_banks', schema=None) as batch_op:
        batch_op.drop_constraint(batch_op.f('fk_question_banks_exam_id_exams'), type_='foreignkey')
        batch_op.drop_index(batch_op.f('ix_question_banks_exam_id'))
        batch_op.drop_column('exam_id')
