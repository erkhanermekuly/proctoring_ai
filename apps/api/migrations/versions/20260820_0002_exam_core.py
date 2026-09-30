"""Exam core, assignments, sessions and versioned answers."""

import sqlalchemy as sa
from alembic import op

revision = "20260820_0002"
down_revision = "20260820_0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "question_banks",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("organization_id", "name", name="uq_question_banks_org_name"),
    )
    op.create_index("ix_question_banks_organization_id", "question_banks", ["organization_id"])
    op.create_table(
        "questions",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("bank_id", sa.String(36), sa.ForeignKey("question_banks.id"), nullable=False),
        sa.Column("question_type", sa.String(40), nullable=False),
        sa.Column("prompt", sa.Text(), nullable=False),
        sa.Column("content_json", sa.JSON(), nullable=True),
        sa.Column("correct_answer_json", sa.JSON(), nullable=True),
        sa.Column("points", sa.Numeric(8, 2), nullable=False),
        sa.Column("difficulty", sa.String(32), nullable=True),
        sa.Column("tags_json", sa.JSON(), nullable=True),
        sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_questions_organization_id", "questions", ["organization_id"])
    op.create_index("ix_questions_bank_id", "questions", ["bank_id"])
    op.create_index("ix_questions_bank_type", "questions", ["bank_id", "question_type"])
    op.create_table(
        "answer_options",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("question_id", sa.String(36), sa.ForeignKey("questions.id"), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.UniqueConstraint("question_id", "position", name="uq_options_position"),
    )
    op.create_index("ix_answer_options_question_id", "answer_options", ["question_id"])
    op.create_table(
        "exams",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("status", sa.String(20), nullable=False),
        sa.Column("starts_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("ends_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("duration_minutes", sa.Integer(), nullable=False),
        sa.Column("max_attempts", sa.Integer(), nullable=False),
        sa.Column("randomize_questions", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("randomize_options", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("created_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_exams_organization_id", "exams", ["organization_id"])
    op.create_table(
        "exam_sections",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("exam_id", sa.String(36), sa.ForeignKey("exams.id"), nullable=False),
        sa.Column("title", sa.String(255), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.UniqueConstraint("exam_id", "position", name="uq_exam_section_position"),
    )
    op.create_index("ix_exam_sections_exam_id", "exam_sections", ["exam_id"])
    op.create_table(
        "exam_questions",
        sa.Column("exam_id", sa.String(36), sa.ForeignKey("exams.id"), primary_key=True),
        sa.Column("question_id", sa.String(36), sa.ForeignKey("questions.id"), primary_key=True),
        sa.Column("section_id", sa.String(36), sa.ForeignKey("exam_sections.id"), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("points_override", sa.Numeric(8, 2), nullable=True),
    )
    op.create_table(
        "exam_assignments",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("exam_id", sa.String(36), sa.ForeignKey("exams.id"), nullable=False),
        sa.Column("student_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("assigned_by", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("assigned_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("exam_id", "student_id", name="uq_exam_assignments_student"),
    )
    op.create_index("ix_exam_assignments_organization_id", "exam_assignments", ["organization_id"])
    op.create_index("ix_exam_assignments_exam_id", "exam_assignments", ["exam_id"])
    op.create_index("ix_exam_assignments_student_id", "exam_assignments", ["student_id"])
    op.create_table(
        "exam_sessions",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column(
            "organization_id", sa.String(36), sa.ForeignKey("organizations.id"), nullable=False
        ),
        sa.Column("exam_id", sa.String(36), sa.ForeignKey("exams.id"), nullable=False),
        sa.Column(
            "assignment_id", sa.String(36), sa.ForeignKey("exam_assignments.id"), nullable=False
        ),
        sa.Column("student_id", sa.String(36), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("attempt_number", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(24), nullable=False),
        sa.Column("server_deadline", sa.DateTime(timezone=True), nullable=True),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("submitted_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("assignment_id", "attempt_number", name="uq_session_attempt"),
    )
    op.create_index("ix_exam_sessions_organization_id", "exam_sessions", ["organization_id"])
    op.create_index("ix_exam_sessions_exam_id", "exam_sessions", ["exam_id"])
    op.create_index("ix_exam_sessions_assignment_id", "exam_sessions", ["assignment_id"])
    op.create_index("ix_exam_sessions_student_id", "exam_sessions", ["student_id"])
    op.create_index("ix_sessions_student_status", "exam_sessions", ["student_id", "status"])
    op.create_table(
        "student_answers",
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), primary_key=True),
        sa.Column("question_id", sa.String(36), sa.ForeignKey("questions.id"), primary_key=True),
        sa.Column("value_json", sa.JSON(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("server_timestamp", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        "answer_revisions",
        sa.Column("id", sa.String(36), primary_key=True),
        sa.Column("session_id", sa.String(36), sa.ForeignKey("exam_sessions.id"), nullable=False),
        sa.Column("question_id", sa.String(36), sa.ForeignKey("questions.id"), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column("value_json", sa.JSON(), nullable=False),
        sa.Column("idempotency_key", sa.String(64), nullable=False),
        sa.Column("client_timestamp", sa.DateTime(timezone=True), nullable=True),
        sa.Column("server_timestamp", sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint("session_id", "idempotency_key", name="uq_answer_revision_idempotency"),
        sa.UniqueConstraint(
            "session_id", "question_id", "version", name="uq_answer_revision_version"
        ),
    )
    op.create_index(
        "ix_answer_revisions_session_time", "answer_revisions", ["session_id", "server_timestamp"]
    )
    if op.get_bind().dialect.name == "mysql":
        op.execute("""
            CREATE TRIGGER answer_revisions_no_update BEFORE UPDATE ON answer_revisions
            FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'answer_revisions are immutable'
        """)
        op.execute("""
            CREATE TRIGGER answer_revisions_no_delete BEFORE DELETE ON answer_revisions
            FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'answer_revisions are immutable'
        """)


def downgrade() -> None:
    if op.get_bind().dialect.name == "mysql":
        op.execute("DROP TRIGGER IF EXISTS answer_revisions_no_delete")
        op.execute("DROP TRIGGER IF EXISTS answer_revisions_no_update")
    op.drop_table("answer_revisions")
    op.drop_table("student_answers")
    op.drop_table("exam_sessions")
    op.drop_table("exam_assignments")
    op.drop_table("exam_questions")
    op.drop_table("exam_sections")
    op.drop_table("exams")
    op.drop_table("answer_options")
    op.drop_table("questions")
    op.drop_table("question_banks")
