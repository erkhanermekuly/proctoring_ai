"""Эталон лица студента и группы преподавателя.

- ``face_references``: эталонное фото (объект в MinIO) и зашифрованный биометрический шаблон;
  ``users.face_enrolled_at`` — признак сохранённого эталона (проверяется в каждом запросе).
- ``groups.owner_id``: преподаватель-владелец группы; право ``groups.manage.own`` роли TEACHER
  позволяет создавать свои группы, добавлять и импортировать в них студентов.
- Новые экзамены по умолчанию требуют сверки лица (``requires_identity_check``); существующие
  экзамены не меняются — выбор преподавателя сохраняется.

Revision ID: 20261003_0016
Revises: 20261002_0015
"""

import uuid

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20261003_0016"
down_revision = "20261002_0015"
branch_labels = None
depends_on = None

NEW_PERMISSIONS = {
    "groups.manage.own": "Manage own groups: create groups, add and import students",
}
ROLE_GRANTS = {"TEACHER": {"groups.manage.own"}}


def dt() -> sa.types.TypeEngine:
    return sa.DateTime(timezone=True).with_variant(mysql.DATETIME(fsp=6), "mysql")


def binary(length: int) -> sa.types.TypeEngine:
    return sa.String(length).with_variant(mysql.VARCHAR(length, collation="utf8mb4_bin"), "mysql")


def grant_permissions() -> None:
    bind = op.get_bind()
    for code, description in NEW_PERMISSIONS.items():
        exists = bind.execute(
            sa.text("SELECT id FROM permissions WHERE code = :code"), {"code": code}
        ).scalar()
        if exists is None:
            bind.execute(
                sa.text(
                    "INSERT INTO permissions (id, code, description) "
                    "VALUES (:id, :code, :description)"
                ),
                {"id": str(uuid.uuid4()), "code": code, "description": description},
            )
    for role_code, permission_codes in ROLE_GRANTS.items():
        for permission_code in permission_codes:
            rows = bind.execute(
                sa.text(
                    "SELECT r.id, p.id FROM roles r JOIN permissions p ON p.code = :permission "
                    "WHERE r.code = :role AND NOT EXISTS ("
                    "SELECT 1 FROM role_permissions rp "
                    "WHERE rp.role_id = r.id AND rp.permission_id = p.id)"
                ),
                {"permission": permission_code, "role": role_code},
            ).all()
            for role_id, permission_id in rows:
                bind.execute(
                    sa.text(
                        "INSERT INTO role_permissions (role_id, permission_id) "
                        "VALUES (:role_id, :permission_id)"
                    ),
                    {"role_id": role_id, "permission_id": permission_id},
                )


def upgrade() -> None:
    with op.batch_alter_table("users") as batch:
        batch.add_column(sa.Column("face_enrolled_at", dt(), nullable=True))

    with op.batch_alter_table("groups") as batch:
        batch.add_column(sa.Column("owner_id", sa.String(36), nullable=True))
        batch.create_foreign_key("fk_groups_owner_id_users", "users", ["owner_id"], ["id"])
        batch.create_index("ix_groups_owner_id", ["owner_id"])

    with op.batch_alter_table("exams") as batch:
        batch.alter_column(
            "requires_identity_check",
            existing_type=sa.Boolean(),
            existing_nullable=False,
            server_default=sa.true(),
        )

    op.create_table(
        "face_references",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("object_key", binary(512), nullable=False, unique=True),
        sa.Column("media_type", sa.String(100), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("embedding_encrypted", sa.Text(), nullable=True),
        sa.Column("model_version", sa.String(100), nullable=False),
        sa.Column("consent_version", sa.String(64), nullable=False),
        sa.Column("details_json", sa.JSON(), nullable=True),
        sa.Column("created_at", dt(), nullable=False),
        sa.Column("revoked_at", dt(), nullable=True),
        sa.Column("revoked_by", sa.String(36), sa.ForeignKey("users.id"), nullable=True),
    )
    op.create_index("ix_face_references_organization_id", "face_references", ["organization_id"])
    op.create_index("ix_face_references_user_status", "face_references", ["user_id", "status"])

    grant_permissions()


def downgrade() -> None:
    bind = op.get_bind()
    codes = list(NEW_PERMISSIONS)
    bind.execute(
        sa.text(
            "DELETE FROM role_permissions WHERE permission_id IN "
            "(SELECT id FROM permissions WHERE code IN :codes)"
        ).bindparams(sa.bindparam("codes", expanding=True)),
        {"codes": codes},
    )
    bind.execute(
        sa.text("DELETE FROM permissions WHERE code IN :codes").bindparams(
            sa.bindparam("codes", expanding=True)
        ),
        {"codes": codes},
    )
    op.drop_table("face_references")

    with op.batch_alter_table("exams") as batch:
        batch.alter_column(
            "requires_identity_check",
            existing_type=sa.Boolean(),
            existing_nullable=False,
            server_default=sa.false(),
        )

    # MySQL: внешний ключ снимается раньше индекса, на который он опирается.
    with op.batch_alter_table("groups") as batch:
        batch.drop_constraint("fk_groups_owner_id_users", type_="foreignkey")
        batch.drop_index("ix_groups_owner_id")
        batch.drop_column("owner_id")

    with op.batch_alter_table("users") as batch:
        batch.drop_column("face_enrolled_at")
