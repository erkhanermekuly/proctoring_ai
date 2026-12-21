"""In-person face reference registered by staff (ADR-013, HYB-03).

``identity.enroll`` for TEACHER and ADMINISTRATOR; ``face_references.object_key`` becomes
nullable: a reference registered by staff keeps only the encrypted template, not the photo.
"""

import uuid

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261221_0033"
down_revision = "20261221_0032"
branch_labels = None
depends_on = None

PERMISSION = "identity.enroll"
ROLES = ("ADMINISTRATOR", "TEACHER")
OBJECT_KEY = sa.String(512).with_variant(mysql.VARCHAR(512, collation="utf8mb4_bin"), "mysql")


def upgrade():
    with op.batch_alter_table("face_references") as batch:
        batch.alter_column("object_key", existing_type=OBJECT_KEY, nullable=True)
    bind = op.get_bind()
    permission_id = bind.execute(
        sa.text("SELECT id FROM permissions WHERE code = :code"), {"code": PERMISSION}
    ).scalar()
    if permission_id is None:
        permission_id = str(uuid.uuid4())
        bind.execute(
            sa.text(
                "INSERT INTO permissions (id, code, description) VALUES (:id, :code, :description)"
            ),
            {
                "id": permission_id,
                "code": PERMISSION,
                "description": "Register a student's face reference in person",
            },
        )
    for role in ROLES:
        role_ids = bind.execute(
            sa.text(
                "SELECT r.id FROM roles r WHERE r.code = :role AND NOT EXISTS ("
                "SELECT 1 FROM role_permissions rp "
                "WHERE rp.role_id = r.id AND rp.permission_id = :permission)"
            ),
            {"role": role, "permission": permission_id},
        ).scalars()
        for role_id in list(role_ids):
            bind.execute(
                sa.text(
                    "INSERT INTO role_permissions (role_id, permission_id) "
                    "VALUES (:role, :permission)"
                ),
                {"role": role_id, "permission": permission_id},
            )


def downgrade():
    bind = op.get_bind()
    bind.execute(
        sa.text(
            "DELETE FROM role_permissions WHERE permission_id IN "
            "(SELECT id FROM permissions WHERE code = :code)"
        ),
        {"code": PERMISSION},
    )
    bind.execute(sa.text("DELETE FROM permissions WHERE code = :code"), {"code": PERMISSION})
    # The previous schema requires a photo; references without one cannot be represented there.
    bind.execute(sa.text("DELETE FROM face_references WHERE object_key IS NULL"))
    with op.batch_alter_table("face_references") as batch:
        batch.alter_column("object_key", existing_type=OBJECT_KEY, nullable=False)
