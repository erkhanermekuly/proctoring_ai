"""Record versioned outputs of authorized research agents."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261217_0028"
down_revision = "20261217_0027"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "agent_runs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("org", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False),
        sa.Column("scope_id", sa.String(36), nullable=False),
        sa.Column("agent_id", sa.String(3), nullable=False),
        sa.Column("actor", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("failure", sa.String(48), nullable=True),
        sa.Column("model_version", sa.String(48), nullable=False),
        sa.Column("prompt_version", sa.String(32), nullable=False),
        sa.Column("schema_version", sa.String(32), nullable=False),
        sa.Column("duration_ms", sa.Integer, nullable=False),
        sa.Column("result", sa.JSON, nullable=False),
        sa.Column("lease", mysql.DATETIME(fsp=6), nullable=True),
        sa.Column("created_at", mysql.DATETIME(fsp=6), nullable=False),
    )
    op.create_index("ix_agent_queue", "agent_runs", ["status", "lease", "created_at"])
    op.create_index("ix_agent_scope", "agent_runs", ["org", "scope_id", "agent_id"])


def downgrade():
    op.drop_table("agent_runs")
