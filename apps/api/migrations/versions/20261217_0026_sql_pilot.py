"""Add isolated SQL pilot. Ordinary sessions require no backfill."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261217_0026"
down_revision = "20261019_0025"
branch_labels = None
depends_on = None


def upgrade():
    def pk():
        return sa.Column("id", sa.String(36), primary_key=True)

    def ref(name, table):
        return sa.Column(
            name, sa.String(36), sa.ForeignKey(table + ".id"), nullable=name == "session_id"
        )

    def col(name, t):
        return sa.Column(name, t, nullable=False)

    op.create_table(
        "study_protocols",
        pk(),
        ref("org", "organizations"),
        col("revision", sa.Integer()),
        col("version", sa.Integer()),
        col("state", sa.String(16)),
        ref("owner", "users"),
        col("manifest", sa.JSON()),
        col("reviews", sa.JSON()),
        col("fingerprint", sa.String(64)),
        sa.UniqueConstraint("org", "revision", name="uq_study_revision"),
    )
    op.create_table(
        "study_participations",
        pk(),
        ref("protocol", "study_protocols"),
        ref("student", "users"),
        ref("session_id", "exam_sessions"),
        col("version", sa.Integer()),
        col("state", sa.String(24)),
        col("data", sa.JSON()),
        sa.UniqueConstraint("protocol", "student", name="uq_study_person"),
    )
    op.create_table(
        "study_commands",
        pk(),
        ref("org", "organizations"),
        ref("actor", "users"),
        col(
            "token", sa.String(64).with_variant(mysql.VARCHAR(64, collation="utf8mb4_bin"), "mysql")
        ),
        col("fingerprint", sa.String(64)),
        col("receipt", sa.JSON()),
        sa.UniqueConstraint("org", "actor", "token", name="uq_study_command"),
    )


def downgrade():
    for name in ("study_commands", "study_participations", "study_protocols"):
        op.drop_table(name)
