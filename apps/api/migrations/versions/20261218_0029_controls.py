"""Organization settings and frozen oral round options."""

import sqlalchemy as sa
from alembic import op

revision = "20261218_0029"
down_revision = "20261217_0028"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("organizations", sa.Column("controls", sa.JSON(), nullable=True))
    op.add_column(
        "organizations",
        sa.Column("controls_revision", sa.Integer(), nullable=False, server_default="0"),
    )
    op.add_column(
        "organizations",
        sa.Column("follow_up", sa.Boolean(), nullable=False, server_default=sa.true()),
    )
    op.add_column("post_test_rounds", sa.Column("options", sa.JSON(), nullable=True))


def downgrade():
    op.drop_column("post_test_rounds", "options")
    for key in ("follow_up", "controls_revision", "controls"):
        op.drop_column("organizations", key)
