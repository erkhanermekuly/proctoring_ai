"""Vendor-neutral integration connections and idempotent sync staging."""

import sqlalchemy as sa
from alembic import op

revision = "20260820_0010"
down_revision = "20260820_0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "integration_connections",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("provider", sa.String(32), nullable=False),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("endpoint", sa.String(1000), nullable=False),
        sa.Column("config_json", sa.JSON(), nullable=False),
        sa.Column("encrypted_secret", sa.Text(), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("organization_id", "provider", "name", name="uq_integration_name"),
    )
    op.create_index(
        "ix_integration_connections_organization_id", "integration_connections", ["organization_id"]
    )
    op.create_table(
        "integration_sync_jobs",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column(
            "connection_id",
            sa.String(36),
            sa.ForeignKey("integration_connections.id"),
            nullable=False,
        ),
        sa.Column("direction", sa.String(16), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("idempotency_key", sa.String(64), nullable=False),
        sa.Column("counts_json", sa.JSON(), nullable=False),
        sa.Column("error_code", sa.String(100), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("finished_at", sa.DateTime(timezone=True), nullable=True),
        sa.UniqueConstraint("connection_id", "idempotency_key", name="uq_sync_idempotency"),
    )
    op.create_index(
        "ix_integration_sync_jobs_organization_id", "integration_sync_jobs", ["organization_id"]
    )
    op.create_index(
        "ix_integration_sync_jobs_connection_id", "integration_sync_jobs", ["connection_id"]
    )
    op.create_table(
        "external_entities",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column(
            "connection_id",
            sa.String(36),
            sa.ForeignKey("integration_connections.id"),
            nullable=False,
        ),
        sa.Column("entity_type", sa.String(32), nullable=False),
        sa.Column("external_id", sa.String(255), nullable=False),
        sa.Column("payload_json", sa.JSON(), nullable=False),
        sa.Column("checksum", sa.String(64), nullable=False),
        sa.Column("synced_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint(
            "connection_id", "entity_type", "external_id", name="uq_external_entity"
        ),
    )
    op.create_index(
        "ix_external_entities_organization_id", "external_entities", ["organization_id"]
    )
    op.create_index("ix_external_entities_connection_id", "external_entities", ["connection_id"])
    op.create_index("ix_external_org_type", "external_entities", ["organization_id", "entity_type"])
    if op.get_bind().dialect.name == "mysql":
        op.execute(
            "INSERT IGNORE INTO permissions (id, code, description) "
            "VALUES (UUID(), 'integrations.manage', 'Manage external integrations')"
        )
        op.execute(
            "INSERT IGNORE INTO role_permissions (role_id, permission_id) "
            "SELECT r.id,p.id FROM roles r JOIN permissions p "
            "WHERE r.code='ADMINISTRATOR' AND p.code='integrations.manage'"
        )


def downgrade() -> None:
    if op.get_bind().dialect.name == "mysql":
        op.execute(
            "DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id "
            "WHERE p.code='integrations.manage'"
        )
        op.execute("DELETE FROM permissions WHERE code='integrations.manage'")
    op.drop_table("external_entities")
    op.drop_table("integration_sync_jobs")
    op.drop_table("integration_connections")
