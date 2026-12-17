"""Grouped incidents and immutable human review decisions."""

import sqlalchemy as sa
from alembic import op

revision = "20260820_0008"
down_revision = "20260820_0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "proctoring_incidents",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("severity", sa.String(20), nullable=False),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("event_count", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index(
        "ix_incidents_org_status", "proctoring_incidents", ["organization_id", "status"]
    )
    op.create_index(
        "ix_incidents_session_time", "proctoring_incidents", ["session_id", "started_at"]
    )
    op.create_index(
        "ix_proctoring_incidents_organization_id", "proctoring_incidents", ["organization_id"]
    )
    op.create_index("ix_proctoring_incidents_session_id", "proctoring_incidents", ["session_id"])
    op.create_table(
        "incident_events",
        sa.Column(
            "incident_id", sa.String(36), sa.ForeignKey("proctoring_incidents.id"), primary_key=True
        ),
        sa.Column(
            "event_id", sa.String(36), sa.ForeignKey("proctoring_events.id"), primary_key=True
        ),
        sa.Column("linked_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        "incident_reviews",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column(
            "incident_id", sa.String(36), sa.ForeignKey("proctoring_incidents.id"), nullable=False
        ),
        sa.Column("reviewer_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("decision", sa.String(24), nullable=False),
        sa.Column("rationale", sa.Text(), nullable=False),
        sa.Column("previous_status", sa.String(24), nullable=False),
        sa.Column("idempotency_key", sa.String(64), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("incident_id", "idempotency_key", name="uq_review_idempotency"),
    )
    op.create_index("ix_incident_reviews_organization_id", "incident_reviews", ["organization_id"])
    op.create_index("ix_incident_reviews_incident_id", "incident_reviews", ["incident_id"])
    if op.get_bind().dialect.name == "mysql":
        op.execute(
            "CREATE TRIGGER incident_reviews_no_update BEFORE UPDATE ON incident_reviews "
            "FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'incident review is immutable'"
        )
        op.execute(
            "CREATE TRIGGER incident_reviews_no_delete BEFORE DELETE ON incident_reviews "
            "FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'incident review is immutable'"
        )


def downgrade() -> None:
    if op.get_bind().dialect.name == "mysql":
        op.execute("DROP TRIGGER IF EXISTS incident_reviews_no_delete")
        op.execute("DROP TRIGGER IF EXISTS incident_reviews_no_update")
    op.drop_table("incident_reviews")
    op.drop_table("incident_events")
    op.drop_table("proctoring_incidents")
