"""Indexes for active sessions, incident queues and sync workers."""

from alembic import op

revision = "20260820_0011"
down_revision = "20260820_0010"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_index(
        "ix_sessions_org_status_deadline",
        "exam_sessions",
        ["organization_id", "status", "server_deadline"],
    )
    op.create_index(
        "ix_incidents_org_status_updated",
        "proctoring_incidents",
        ["organization_id", "status", "updated_at"],
    )
    op.create_index("ix_events_org_created", "proctoring_events", ["organization_id", "created_at"])
    op.create_index(
        "ix_sync_jobs_status_started", "integration_sync_jobs", ["status", "started_at"]
    )


def downgrade() -> None:
    op.drop_index("ix_sync_jobs_status_started", table_name="integration_sync_jobs")
    op.drop_index("ix_events_org_created", table_name="proctoring_events")
    op.drop_index("ix_incidents_org_status_updated", table_name="proctoring_incidents")
    op.drop_index("ix_sessions_org_status_deadline", table_name="exam_sessions")
