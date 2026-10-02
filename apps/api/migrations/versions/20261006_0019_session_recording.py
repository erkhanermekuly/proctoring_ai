"""Полная запись попытки: фрагменты в evidence_artifacts (kind=RECORDING, segment_index).

Revision ID: 20261006_0019
Revises: 20261005_0018
"""

import sqlalchemy as sa
from alembic import op

revision = "20261006_0019"
down_revision = "20261005_0018"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "evidence_artifacts",
        sa.Column("kind", sa.String(16), nullable=False, server_default="CLIP"),
    )
    op.add_column("evidence_artifacts", sa.Column("segment_index", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("evidence_artifacts", "segment_index")
    op.drop_column("evidence_artifacts", "kind")
