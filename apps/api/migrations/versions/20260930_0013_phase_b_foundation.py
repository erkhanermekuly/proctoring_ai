"""Microsecond timestamps on MySQL, binary key collation, accounts/MFA, groups, media files,
proctor messages, appeals, accommodations, sensors, incident kinds and new permissions."""

import uuid

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import mysql

revision = "20260930_0013"
down_revision = "20260929_0012"
branch_labels = None
depends_on = None

# (table, column, nullable) — все datetime-колонки таблиц, существовавших до 0013.
DATETIME_COLUMNS = [
    ("organizations", "created_at", False),
    ("users", "created_at", False),
    ("users", "updated_at", False),
    ("audit_logs", "created_at", False),
    ("integration_connections", "created_at", False),
    ("integration_connections", "updated_at", False),
    ("proctoring_policies", "created_at", False),
    ("question_banks", "created_at", False),
    ("refresh_tokens", "expires_at", False),
    ("refresh_tokens", "created_at", False),
    ("refresh_tokens", "used_at", True),
    ("refresh_tokens", "revoked_at", True),
    ("user_roles", "assigned_at", False),
    ("exams", "starts_at", False),
    ("exams", "ends_at", False),
    ("exams", "created_at", False),
    ("exams", "updated_at", False),
    ("external_entities", "synced_at", False),
    ("integration_sync_jobs", "started_at", False),
    ("integration_sync_jobs", "finished_at", True),
    ("questions", "created_at", False),
    ("exam_assignments", "assigned_at", False),
    ("exam_staff", "assigned_at", False),
    ("exam_sessions", "server_deadline", True),
    ("exam_sessions", "started_at", True),
    ("exam_sessions", "submitted_at", True),
    ("exam_sessions", "last_heartbeat_at", True),
    ("exam_sessions", "created_at", False),
    ("answer_revisions", "client_timestamp", True),
    ("answer_revisions", "server_timestamp", False),
    ("evidence_artifacts", "started_at", False),
    ("evidence_artifacts", "ended_at", False),
    ("evidence_artifacts", "created_at", False),
    ("evidence_artifacts", "uploaded_at", True),
    ("evidence_artifacts", "expires_at", False),
    ("evidence_artifacts", "deleted_at", True),
    ("identity_checks", "reviewed_at", True),
    ("identity_checks", "created_at", False),
    ("identity_checks", "expires_at", False),
    ("identity_checks", "deleted_at", True),
    ("proctoring_events", "started_at", False),
    ("proctoring_events", "ended_at", True),
    ("proctoring_events", "created_at", False),
    ("proctoring_incidents", "started_at", False),
    ("proctoring_incidents", "ended_at", False),
    ("proctoring_incidents", "created_at", False),
    ("proctoring_incidents", "updated_at", False),
    ("risk_snapshots", "created_at", False),
    ("session_consents", "accepted_at", False),
    ("session_risk", "updated_at", False),
    ("student_answers", "server_timestamp", False),
    ("student_answers", "graded_at", True),
    ("system_checks", "created_at", False),
    ("incident_events", "linked_at", False),
    ("incident_reviews", "created_at", False),
]

# (table, column, length, nullable) — ключи с регистрозависимым сравнением в MySQL.
BINARY_COLUMNS = [
    ("answer_revisions", "idempotency_key", 64, False),
    ("evidence_artifacts", "idempotency_key", 64, False),
    ("incident_reviews", "idempotency_key", 64, False),
    ("integration_sync_jobs", "idempotency_key", 64, False),
    ("external_entities", "external_id", 255, False),
    ("evidence_artifacts", "object_key", 512, False),
    ("identity_checks", "object_key", 512, False),
]

NEW_PERMISSIONS = {
    "proctoring.control": "Manage a running session: messages, manual incidents, termination",
    "groups.manage": "Manage groups and import users",
    "users.manage": "Disable users, reset passwords and MFA",
}
ROLE_GRANTS = {
    "ADMINISTRATOR": {"proctoring.control", "groups.manage", "users.manage"},
    "TEACHER": {"proctoring.control"},
    "PROCTOR": {"proctoring.control"},
}


def dt() -> sa.types.TypeEngine:
    return sa.DateTime(timezone=True).with_variant(mysql.DATETIME(fsp=6), "mysql")


def binary(length: int) -> sa.types.TypeEngine:
    return sa.String(length).with_variant(mysql.VARCHAR(length, collation="utf8mb4_bin"), "mysql")


def is_mysql() -> bool:
    return op.get_bind().dialect.name == "mysql"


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
    if is_mysql():
        for table, column, nullable in DATETIME_COLUMNS:
            op.alter_column(
                table,
                column,
                type_=mysql.DATETIME(fsp=6),
                existing_type=mysql.DATETIME(),
                existing_nullable=nullable,
            )
        for table, column, length, nullable in BINARY_COLUMNS:
            op.alter_column(
                table,
                column,
                type_=mysql.VARCHAR(length, collation="utf8mb4_bin"),
                existing_type=sa.String(length),
                existing_nullable=nullable,
            )

    with op.batch_alter_table("users") as batch:
        batch.add_column(
            sa.Column(
                "must_change_password", sa.Boolean(), nullable=False, server_default=sa.false()
            )
        )
        batch.add_column(sa.Column("password_changed_at", dt(), nullable=True))
        batch.add_column(sa.Column("last_login_at", dt(), nullable=True))
        batch.add_column(sa.Column("mfa_secret_encrypted", sa.Text(), nullable=True))
        batch.add_column(sa.Column("mfa_enabled_at", dt(), nullable=True))
        batch.add_column(sa.Column("mfa_recovery_codes", sa.JSON(), nullable=True))

    op.create_table(
        "groups",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("code", sa.String(64), nullable=True),
        sa.Column("external_id", binary(255), nullable=True),
        sa.Column("created_at", dt(), nullable=False),
        sa.UniqueConstraint("organization_id", "name", name="uq_groups_org_name"),
    )
    op.create_index("ix_groups_organization_id", "groups", ["organization_id"])
    op.create_table(
        "user_groups",
        sa.Column("user_id", sa.String(36), sa.ForeignKey("users.id"), primary_key=True),
        sa.Column("group_id", sa.String(36), sa.ForeignKey("groups.id"), primary_key=True),
        sa.Column("added_at", dt(), nullable=False),
    )
    op.create_index("ix_user_groups_group_id", "user_groups", ["group_id"])

    with op.batch_alter_table("questions") as batch:
        batch.add_column(sa.Column("updated_at", dt(), nullable=True))

    with op.batch_alter_table("exams") as batch:
        batch.add_column(sa.Column("allowed_materials", sa.Text(), nullable=True))
        batch.add_column(
            sa.Column(
                "results_visibility",
                sa.String(20),
                nullable=False,
                server_default="AFTER_GRADING",
            )
        )
        batch.add_column(sa.Column("policy_id", sa.String(36), nullable=True))
        batch.add_column(sa.Column("questions_per_attempt", sa.Integer(), nullable=True))
        batch.create_foreign_key(
            "fk_exams_policy_id_proctoring_policies",
            "proctoring_policies",
            ["policy_id"],
            ["id"],
        )

    with op.batch_alter_table("exam_assignments") as batch:
        batch.add_column(
            sa.Column("extra_time_minutes", sa.Integer(), nullable=False, server_default="0")
        )
        batch.add_column(sa.Column("accommodations_json", sa.JSON(), nullable=True))

    with op.batch_alter_table("exam_sessions") as batch:
        batch.add_column(sa.Column("selected_question_ids", sa.JSON(), nullable=True))
        batch.add_column(sa.Column("sensor_status_json", sa.JSON(), nullable=True))
        batch.add_column(sa.Column("sensor_updated_at", dt(), nullable=True))
        batch.add_column(sa.Column("terminated_by", sa.String(36), nullable=True))
        batch.add_column(sa.Column("termination_reason", sa.Text(), nullable=True))
        batch.create_foreign_key(
            "fk_exam_sessions_terminated_by_users", "users", ["terminated_by"], ["id"]
        )
        batch.create_index("ix_sessions_status_deadline", ["status", "server_deadline"])
        batch.create_index("ix_sessions_status_heartbeat", ["status", "last_heartbeat_at"])

    with op.batch_alter_table("student_answers") as batch:
        batch.add_column(sa.Column("grader_comment", sa.Text(), nullable=True))

    with op.batch_alter_table("identity_checks") as batch:
        batch.create_index("ix_identity_checks_deleted_expires", ["deleted_at", "expires_at"])

    with op.batch_alter_table("proctoring_incidents") as batch:
        batch.add_column(sa.Column("primary_event_type", sa.String(64), nullable=True))
        batch.add_column(sa.Column("kind", sa.String(16), nullable=False, server_default="AUTO"))
        batch.add_column(sa.Column("created_by", sa.String(36), nullable=True))
        batch.add_column(sa.Column("escalated_to", sa.String(20), nullable=True))
        batch.add_column(sa.Column("escalated_at", dt(), nullable=True))
        batch.add_column(sa.Column("escalation_note", sa.Text(), nullable=True))
        batch.create_foreign_key(
            "fk_proctoring_incidents_created_by_users", "users", ["created_by"], ["id"]
        )
    # Заголовок инцидента строился как event_type.replace("_", " ").title().
    op.execute(
        "UPDATE proctoring_incidents SET primary_event_type = UPPER(REPLACE(title, ' ', '_')) "
        "WHERE primary_event_type IS NULL"
    )
    op.execute("UPDATE proctoring_incidents SET kind = 'TECHNICAL' WHERE severity = 'technical'")

    op.create_table(
        "media_files",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("kind", sa.String(32), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("object_key", binary(512), nullable=False, unique=True),
        sa.Column("media_type", sa.String(100), nullable=False),
        sa.Column("filename", sa.String(255), nullable=False),
        sa.Column("size_bytes", sa.Integer(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("uploaded_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("question_id", sa.String(36), sa.ForeignKey("questions.id"), nullable=True),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=True),
        sa.Column("created_at", dt(), nullable=False),
        sa.Column("expires_at", dt(), nullable=True),
        sa.Column("deleted_at", dt(), nullable=True),
    )
    op.create_index("ix_media_files_organization_id", "media_files", ["organization_id"])
    op.create_index("ix_media_files_question_id", "media_files", ["question_id"])
    op.create_index("ix_media_files_session_id", "media_files", ["session_id"])
    op.create_index("ix_media_files_org_kind", "media_files", ["organization_id", "kind"])

    op.create_table(
        "proctor_messages",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("sender_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("created_at", dt(), nullable=False),
        sa.Column("acknowledged_at", dt(), nullable=True),
    )
    op.create_index("ix_proctor_messages_organization_id", "proctor_messages", ["organization_id"])
    op.create_index("ix_proctor_messages_session_id", "proctor_messages", ["session_id"])

    op.create_table(
        "appeals",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column(
            "incident_id",
            sa.String(36),
            sa.ForeignKey("proctoring_incidents.id"),
            nullable=False,
        ),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("student_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("rationale", sa.Text(), nullable=False),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("created_at", dt(), nullable=False),
        sa.Column("resolved_by", sa.String(36), sa.ForeignKey("users.id"), nullable=True),
        sa.Column("resolved_at", dt(), nullable=True),
        sa.Column("resolution_rationale", sa.Text(), nullable=True),
        sa.UniqueConstraint("incident_id", name="uq_appeals_incident"),
    )
    op.create_index("ix_appeals_organization_id", "appeals", ["organization_id"])
    op.create_index("ix_appeals_session_id", "appeals", ["session_id"])
    op.create_index("ix_appeals_student_id", "appeals", ["student_id"])
    op.create_index("ix_appeals_org_status", "appeals", ["organization_id", "status"])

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
    op.drop_table("appeals")
    op.drop_table("proctor_messages")
    op.drop_table("media_files")

    with op.batch_alter_table("proctoring_incidents") as batch:
        batch.drop_constraint("fk_proctoring_incidents_created_by_users", type_="foreignkey")
        for column in (
            "escalation_note",
            "escalated_at",
            "escalated_to",
            "created_by",
            "kind",
            "primary_event_type",
        ):
            batch.drop_column(column)
    with op.batch_alter_table("identity_checks") as batch:
        batch.drop_index("ix_identity_checks_deleted_expires")
    with op.batch_alter_table("student_answers") as batch:
        batch.drop_column("grader_comment")
    with op.batch_alter_table("exam_sessions") as batch:
        batch.drop_index("ix_sessions_status_heartbeat")
        batch.drop_index("ix_sessions_status_deadline")
        batch.drop_constraint("fk_exam_sessions_terminated_by_users", type_="foreignkey")
        for column in (
            "termination_reason",
            "terminated_by",
            "sensor_updated_at",
            "sensor_status_json",
            "selected_question_ids",
        ):
            batch.drop_column(column)
    with op.batch_alter_table("exam_assignments") as batch:
        batch.drop_column("accommodations_json")
        batch.drop_column("extra_time_minutes")
    with op.batch_alter_table("exams") as batch:
        batch.drop_constraint("fk_exams_policy_id_proctoring_policies", type_="foreignkey")
        for column in (
            "questions_per_attempt",
            "policy_id",
            "results_visibility",
            "allowed_materials",
        ):
            batch.drop_column(column)
    with op.batch_alter_table("questions") as batch:
        batch.drop_column("updated_at")
    op.drop_table("user_groups")
    op.drop_table("groups")
    with op.batch_alter_table("users") as batch:
        for column in (
            "mfa_recovery_codes",
            "mfa_enabled_at",
            "mfa_secret_encrypted",
            "last_login_at",
            "password_changed_at",
            "must_change_password",
        ):
            batch.drop_column(column)

    if is_mysql():
        for table, column, length, nullable in BINARY_COLUMNS:
            op.alter_column(
                table,
                column,
                type_=sa.String(length),
                existing_type=mysql.VARCHAR(length, collation="utf8mb4_bin"),
                existing_nullable=nullable,
            )
        for table, column, nullable in DATETIME_COLUMNS:
            op.alter_column(
                table,
                column,
                type_=mysql.DATETIME(),
                existing_type=mysql.DATETIME(fsp=6),
                existing_nullable=nullable,
            )
