"""Exam staff scope, identity checks, oversight permissions, consent NOT NULL."""

import uuid

import sqlalchemy as sa
from alembic import op

revision = "20260929_0012"
down_revision = "20260820_0011"
branch_labels = None
depends_on = None

NEW_PERMISSIONS = {
    "exams.oversee": "Access to every exam of the organization (oversight roles)",
    "identity.review": "Review identity check captures",
    "users.read": "List organization users",
}
ROLE_GRANTS = {
    "ADMINISTRATOR": {"exams.oversee", "identity.review", "users.read"},
    "EXAM_COMMITTEE": {"exams.oversee", "identity.review", "users.read"},
    "PROCTOR": {"identity.review", "users.read"},
    "TEACHER": {"users.read"},
}


def _grant_permissions() -> None:
    """Idempotent permission/role seeding that works on MySQL and SQLite."""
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
    # DDL в MySQL не транзакционен: миграция должна переживать повторный запуск после сбоя
    # на середине, поэтому таблицы и индексы создаются только если их ещё нет, а данные,
    # мешающие NOT NULL, очищаются до изменения схемы.
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    existing_tables = set(inspector.get_table_names())
    # Согласия без сессии (колонка была nullable в 0004) — осиротевшие записи.
    op.execute("DELETE FROM session_consents WHERE session_id IS NULL")
    if "exam_staff" in existing_tables:
        _create_identity_checks(existing_tables)
        _finish()
        return
    op.create_table(
        "exam_staff",
        sa.Column("exam_id", sa.String(36), sa.ForeignKey("exams.id"), primary_key=True),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), primary_key=True),
        sa.Column("role", sa.String(16), nullable=False),
        sa.Column("assigned_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("assigned_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_exam_staff_user_id", "exam_staff", ["user_id"])
    _create_identity_checks(existing_tables)
    _finish()


def _create_identity_checks(existing_tables: set[str]) -> None:
    if "identity_checks" in existing_tables:
        return
    op.create_table(
        "identity_checks",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("method", sa.String(32), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("object_key", sa.String(512), nullable=False, unique=True),
        sa.Column("media_type", sa.String(100), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("details_json", sa.JSON(), nullable=True),
        sa.Column("reviewed_by", sa.String(36), sa.ForeignKey("users.id"), nullable=True),
        sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("deleted_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_index("ix_identity_checks_organization_id", "identity_checks", ["organization_id"])
    op.create_index("ix_identity_checks_session_id", "identity_checks", ["session_id"])
    op.create_index("ix_identity_checks_retention", "identity_checks", ["status", "expires_at"])


def _finish() -> None:
    # Migration 0004 created the column nullable while the model declares NOT NULL.
    with op.batch_alter_table("session_consents") as batch:
        batch.alter_column("session_id", existing_type=sa.String(36), nullable=False)
    _grant_permissions()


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
    with op.batch_alter_table("session_consents") as batch:
        batch.alter_column("session_id", existing_type=sa.String(36), nullable=True)
    op.drop_table("identity_checks")
    op.drop_table("exam_staff")
