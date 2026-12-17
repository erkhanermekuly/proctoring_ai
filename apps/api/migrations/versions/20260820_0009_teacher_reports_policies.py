"""Versioned proctoring policies and Sprint 9 permissions."""

import sqlalchemy as sa
from alembic import op

revision = "20260820_0009"
down_revision = "20260820_0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "proctoring_policies",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("mode", sa.String(24), nullable=False),
        sa.Column("risk_profile", sa.String(24), nullable=False),
        sa.Column("settings_json", sa.JSON(), nullable=False),
        sa.Column("is_active", sa.Boolean(), nullable=False),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("organization_id", "name", "version", name="uq_policy_version"),
    )
    op.create_index(
        "ix_proctoring_policies_organization_id", "proctoring_policies", ["organization_id"]
    )
    op.create_index("ix_policy_org_active", "proctoring_policies", ["organization_id", "is_active"])
    if op.get_bind().dialect.name == "mysql":
        op.execute(
            "INSERT IGNORE INTO permissions (id, code, description) VALUES "
            "(UUID(), 'policies.manage', 'Manage versioned proctoring policies'), "
            "(UUID(), 'reports.read', 'Read and export exam reports')"
        )
        op.execute(
            "INSERT IGNORE INTO role_permissions (role_id, permission_id) "
            "SELECT r.id, p.id FROM roles r JOIN permissions p "
            "WHERE (r.code = 'ADMINISTRATOR' AND p.code IN ('policies.manage','reports.read')) "
            "OR (r.code IN ('TEACHER','EXAM_COMMITTEE') AND p.code = 'reports.read')"
        )


def downgrade() -> None:
    if op.get_bind().dialect.name == "mysql":
        op.execute(
            "DELETE rp FROM role_permissions rp JOIN permissions p ON p.id=rp.permission_id "
            "WHERE p.code IN ('policies.manage','reports.read')"
        )
        op.execute("DELETE FROM permissions WHERE code IN ('policies.manage','reports.read')")
    op.drop_table("proctoring_policies")
