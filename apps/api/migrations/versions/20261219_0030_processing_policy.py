"""Persist processing policy metadata for new attempts."""

import sqlalchemy as sa
from alembic import op

revision = "20261219_0030"
down_revision = "20261218_0029"
branch_labels = None
depends_on = None


def upgrade():
    for name, length in (("processing_profile", 24), ("policy_version", 32), ("config_hash", 64)):
        op.add_column("exam_sessions", sa.Column(name, sa.String(length), nullable=True))


def downgrade():
    for name in ("config_hash", "policy_version", "processing_profile"):
        op.drop_column("exam_sessions", name)
