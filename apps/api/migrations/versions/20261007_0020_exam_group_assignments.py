"""Назначение экзамена группе как постоянная связь: новые участники группы получают экзамен.

Revision ID: 20261007_0020
Revises: 20261006_0019
"""

import sqlalchemy as sa
from alembic import op

revision = "20261007_0020"
down_revision = "20261006_0019"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "exam_group_assignments",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("exam_id", sa.String(36), sa.ForeignKey("exams.id"), nullable=False),
        sa.Column("group_id", sa.String(36), sa.ForeignKey("groups.id"), nullable=False),
        sa.Column("assigned_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("assigned_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("extra_time_minutes", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("accommodations_json", sa.JSON(), nullable=True),
        sa.UniqueConstraint("exam_id", "group_id", name="uq_exam_group_assignments_group"),
    )
    op.create_index(
        "ix_exam_group_assignments_organization_id", "exam_group_assignments", ["organization_id"]
    )
    op.create_index("ix_exam_group_assignments_exam_id", "exam_group_assignments", ["exam_id"])
    op.create_index("ix_exam_group_assignments_group_id", "exam_group_assignments", ["group_id"])


def downgrade() -> None:
    op.drop_index("ix_exam_group_assignments_group_id", table_name="exam_group_assignments")
    op.drop_index("ix_exam_group_assignments_exam_id", table_name="exam_group_assignments")
    op.drop_index("ix_exam_group_assignments_organization_id", table_name="exam_group_assignments")
    op.drop_table("exam_group_assignments")
