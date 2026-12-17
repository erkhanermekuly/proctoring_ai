"""Миграции на настоящем MySQL 8 (запускаются только при TEST_DATABASE_URL).

Отдельная база ``<имя из TEST_DATABASE_URL>_mig`` пересоздаётся в каждом тесте.
"""

import asyncio
from collections.abc import Iterator
from datetime import UTC, datetime

import pytest
import sqlalchemy as sa
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

import app.bootstrap as bootstrap_module
from app.bootstrap import PERMISSIONS, ROLE_PERMISSIONS
from tests.conftest import IS_MYSQL, mysql_url, recreate_mysql_database, run_alembic

pytestmark = pytest.mark.skipif(not IS_MYSQL, reason="needs TEST_DATABASE_URL (MySQL 8)")


def _script_head() -> str:
    from alembic.script import ScriptDirectory

    from tests.conftest import alembic_config

    return ScriptDirectory.from_config(alembic_config()).get_current_head()


HEAD = _script_head()
PRE_0012 = "20260820_0011"
# Разрешения, которые появились в 0012; «старый» bootstrap их не знал.
NEW_IN_0012 = {"exams.oversee", "identity.review", "users.read"}


@pytest.fixture
def migration_db() -> Iterator[tuple[str, sa.Engine]]:
    name = f"{mysql_url(sync=True).database or 'proctoring_test'}_mig"
    recreate_mysql_database(name)
    engine = sa.create_engine(mysql_url(name, sync=True), poolclass=NullPool)
    yield name, engine
    engine.dispose()


def version(engine: sa.Engine) -> str | None:
    with engine.connect() as connection:
        return connection.scalar(sa.text("SELECT version_num FROM alembic_version"))


def test_mysql_alembic_check_has_no_drift(migration_db: tuple[str, sa.Engine]) -> None:
    """`alembic check`: автогенерация по моделям не находит расхождений со схемой миграций."""
    name, engine = migration_db
    run_alembic(name, "upgrade", "head")
    run_alembic(name, "check")
    assert version(engine) == HEAD


def test_mysql_downgrade_to_base_and_upgrade_again(migration_db: tuple[str, sa.Engine]) -> None:
    name, engine = migration_db
    run_alembic(name, "upgrade", "head")
    run_alembic(name, "downgrade", "base")
    with engine.connect() as connection:
        assert set(sa.inspect(connection).get_table_names()) == {"alembic_version"}
    run_alembic(name, "upgrade", "head")
    run_alembic(name, "check")


def seed_pre_0012(engine: sa.Engine) -> dict[str, int]:
    """Состояние «продакшна» на 0011: старый bootstrap, живые и завершённые сессии."""
    metadata = sa.MetaData()
    metadata.reflect(bind=engine)
    t = metadata.tables
    now = datetime.now(UTC).replace(tzinfo=None, microsecond=0)
    rows: dict[str, list[dict]] = {name: [] for name in t}

    def add(table: str, **values) -> None:  # noqa: ANN003
        rows[table].append(values)

    add("organizations", id="org", name="University", slug="uni", is_active=True, created_at=now)
    with engine.connect() as connection:
        permissions = t["permissions"]
        existing = dict(connection.execute(sa.select(permissions.c.code, permissions.c.id)).all())
    permission_ids = {code: existing.get(code, f"perm-{code}") for code in PERMISSIONS}
    for code, description in PERMISSIONS.items():
        if code not in NEW_IN_0012 and code not in existing:
            add("permissions", id=permission_ids[code], code=code, description=description)
    users = {
        "ADMINISTRATOR": "admin",
        "TEACHER": "teacher",
        "PROCTOR": "proctor",
        "EXAM_COMMITTEE": "committee",
        "STUDENT": "student",
    }
    for code, permission_codes in ROLE_PERMISSIONS.items():
        add("roles", id=f"role-{code}", organization_id="org", code=code, name=code, is_system=True)
        for permission in sorted(permission_codes - NEW_IN_0012):
            add(
                "role_permissions", role_id=f"role-{code}", permission_id=permission_ids[permission]
            )
        user_id = users[code]
        add(
            "users",
            id=user_id,
            organization_id="org",
            email=f"{user_id}@uni.edu",
            full_name=user_id.title(),
            password_hash="x",
            status="ACTIVE",
            token_version=0,
            created_at=now,
            updated_at=now,
        )
        add("user_roles", user_id=user_id, role_id=f"role-{code}", assigned_at=now)
    add(
        "question_banks",
        id="bank",
        organization_id="org",
        name="Bank",
        created_by="teacher",
        created_at=now,
    )
    add(
        "questions",
        id="q1",
        organization_id="org",
        bank_id="bank",
        question_type="SINGLE_CHOICE",
        prompt="2+2",
        correct_answer_json=1,
        points=1,
        is_active=True,
        created_by="teacher",
        created_at=now,
    )
    add("answer_options", id="q1-o0", question_id="q1", text="3", position=0)
    add("answer_options", id="q1-o1", question_id="q1", text="4", position=1)
    add(
        "exams",
        id="exam",
        organization_id="org",
        title="Exam",
        status="PUBLISHED",
        starts_at=now,
        ends_at=now,
        duration_minutes=60,
        max_attempts=2,
        randomize_questions=False,
        randomize_options=False,
        consent_version="1.0",
        requires_camera=True,
        requires_microphone=True,
        requires_screen_share=False,
        requires_identity_check=False,
        created_by="teacher",
        created_at=now,
        updated_at=now,
    )
    add("exam_sections", id="section", exam_id="exam", title="Main", position=0)
    add("exam_questions", exam_id="exam", question_id="q1", section_id="section", position=0)
    add(
        "exam_assignments",
        id="assignment",
        organization_id="org",
        exam_id="exam",
        student_id="student",
        assigned_by="teacher",
        assigned_at=now,
    )
    for number, status in ((1, "COMPLETED"), (2, "IN_PROGRESS")):
        session_id = f"session-{number}"
        add(
            "exam_sessions",
            id=session_id,
            organization_id="org",
            exam_id="exam",
            assignment_id="assignment",
            student_id="student",
            attempt_number=number,
            status=status,
            server_deadline=now,
            started_at=now,
            submitted_at=now if status == "COMPLETED" else None,
            policy_snapshot={"consent_version": "1.0"},
            last_heartbeat_at=now,
            created_at=now,
        )
        add(
            "session_consents",
            id=f"consent-{number}",
            session_id=session_id,
            user_id="student",
            policy_version="1.0",
            accepted_at=now,
        )
        add(
            "system_checks",
            id=f"check-{number}",
            session_id=session_id,
            passed=True,
            results_json={"camera": True},
            created_at=now,
        )
        add(
            "student_answers",
            session_id=session_id,
            question_id="q1",
            value_json=1,
            version=1,
            server_timestamp=now,
            requires_manual_grading=False,
        )
        add(
            "answer_revisions",
            id=f"rev-{number}",
            session_id=session_id,
            question_id="q1",
            version=1,
            value_json=1,
            idempotency_key=f"key-{number}-0001",
            server_timestamp=now,
        )
        add(
            "proctoring_events",
            id=f"event-{number}",
            organization_id="org",
            session_id=session_id,
            sequence_number=1,
            event_type="TAB_HIDDEN",
            source="browser",
            started_at=now,
            severity="medium",
            payload_json={},
            created_at=now,
        )
        add(
            "proctoring_incidents",
            id=f"incident-{number}",
            organization_id="org",
            session_id=session_id,
            status="CONFIRMED",
            severity="medium",
            title="Tab Hidden",
            started_at=now,
            ended_at=now,
            event_count=1,
            created_at=now,
            updated_at=now,
        )
        add(
            "incident_events",
            incident_id=f"incident-{number}",
            event_id=f"event-{number}",
            linked_at=now,
        )
        add(
            "incident_reviews",
            id=f"review-{number}",
            organization_id="org",
            incident_id=f"incident-{number}",
            reviewer_id="proctor",
            decision="CONFIRMED",
            rationale="seen on video",
            previous_status="NEEDS_REVIEW",
            idempotency_key=f"review-{number}-01",
            created_at=now,
        )
        add(
            "evidence_artifacts",
            id=f"evidence-{number}",
            organization_id="org",
            session_id=session_id,
            idempotency_key=f"ev-{number}-0001",
            object_key=f"org/{session_id}/evidence-{number}",
            status="AVAILABLE",
            media_type="video/webm",
            codec="VP9",
            sha256="0" * 64,
            size_bytes=1,
            duration_ms=1000,
            started_at=now,
            ended_at=now,
            trigger_event_ids=[f"event-{number}"],
            created_at=now,
            expires_at=now,
        )
    add(
        "proctoring_policies",
        id="policy",
        organization_id="org",
        name="Default",
        version=1,
        mode="HYBRID",
        risk_profile="BALANCED",
        settings_json={},
        is_active=True,
        created_by="admin",
        created_at=now,
    )
    add(
        "audit_logs",
        id="audit-1",
        organization_id="org",
        actor_id="admin",
        action="system.bootstrap_admin_created",
        object_type="user",
        object_id="admin",
        created_at=now,
    )
    order = [table.name for table in metadata.sorted_tables]
    with engine.begin() as connection:
        for table in order:
            if rows.get(table):
                connection.execute(t[table].insert(), rows[table])
    return {table: len(values) for table, values in rows.items() if values}


def test_mysql_upgrade_from_0011_keeps_data_and_grants_permissions(
    migration_db: tuple[str, sa.Engine],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    name, engine = migration_db
    run_alembic(name, "upgrade", PRE_0012)
    counts = seed_pre_0012(engine)
    run_alembic(name, "upgrade", "head")
    assert version(engine) == HEAD
    with engine.connect() as connection:
        for table, expected in counts.items():
            # Эти две таблицы 0012 обязана дополнить; их проверяет сравнение прав ниже.
            if table in {"permissions", "role_permissions"}:
                continue
            actual = connection.scalar(sa.text(f"SELECT COUNT(*) FROM `{table}`"))  # noqa: S608
            assert actual == expected, table
        consent_column = next(
            column
            for column in sa.inspect(connection).get_columns("session_consents")
            if column["name"] == "session_id"
        )
        assert consent_column["nullable"] is False
        granted = connection.execute(
            sa.text(
                "SELECT r.code, p.code FROM roles r JOIN role_permissions rp ON rp.role_id = r.id "
                "JOIN permissions p ON p.id = rp.permission_id"
            )
        ).all()
    effective: dict[str, set[str]] = {}
    for role_code, permission_code in granted:
        effective.setdefault(role_code, set()).add(permission_code)
    # Historical migrations grant historical rights. The later decision to make PROCTOR an
    # oversight role is applied by the documented post-upgrade bootstrap, not by old DDL.
    historical = {code: set(rights) for code, rights in ROLE_PERMISSIONS.items()}
    historical["PROCTOR"].discard("exams.oversee")
    assert {code: effective.get(code, set()) for code in ROLE_PERMISSIONS} == historical
    monkeypatch.setenv("BOOTSTRAP_ORGANIZATION_NAME", "University")
    monkeypatch.setenv("BOOTSTRAP_ORGANIZATION_SLUG", "uni")
    monkeypatch.setenv("BOOTSTRAP_ADMIN_EMAIL", "admin@uni.edu")
    monkeypatch.setenv("BOOTSTRAP_ADMIN_PASSWORD", "")

    async def sync_roles() -> None:
        async_engine = create_async_engine(mysql_url(name, sync=False), poolclass=NullPool)
        monkeypatch.setattr(bootstrap_module, "SessionFactory", async_sessionmaker(async_engine))
        try:
            await bootstrap_module.bootstrap()
        finally:
            await async_engine.dispose()

    asyncio.run(sync_roles())
    with engine.connect() as connection:
        granted = connection.execute(
            sa.text(
                "SELECT r.code, p.code FROM roles r JOIN role_permissions rp ON rp.role_id = r.id "
                "JOIN permissions p ON p.id = rp.permission_id"
            )
        ).all()
    effective = {}
    for role_code, permission_code in granted:
        effective.setdefault(role_code, set()).add(permission_code)
    assert effective == ROLE_PERMISSIONS
    run_alembic(name, "check")


def test_mysql_0012_leaves_no_partial_schema_on_failure(
    migration_db: tuple[str, sa.Engine],
) -> None:
    name, engine = migration_db
    run_alembic(name, "upgrade", PRE_0012)
    now = datetime.now(UTC).replace(tzinfo=None, microsecond=0)
    with engine.begin() as connection:
        connection.execute(
            sa.text("INSERT INTO organizations VALUES ('org','U','uni',1,:now)"), {"now": now}
        )
        connection.execute(
            sa.text(
                "INSERT INTO users (id, organization_id, email, full_name, password_hash, status,"
                " token_version, created_at, updated_at) VALUES "
                "('student','org','s@uni.edu','S','x','ACTIVE',0,:now,:now)"
            ),
            {"now": now},
        )
        connection.execute(
            sa.text(
                "INSERT INTO session_consents (id, session_id, user_id, policy_version, "
                "accepted_at) VALUES ('orphan-consent', NULL, 'student', '1.0', :now)"
            ),
            {"now": now},
        )
    try:
        run_alembic(name, "upgrade", "head")
    except OperationalError:
        with engine.connect() as connection:
            tables = set(sa.inspect(connection).get_table_names())
        assert version(engine) == PRE_0012
        assert not {"exam_staff", "identity_checks"} & tables, "partial 0012 schema left behind"
        raise
    # 0012 очищает осиротевшие согласия до NOT NULL и доходит до head.
    assert version(engine) == HEAD
    with engine.connect() as connection:
        orphans = connection.scalar(
            sa.text("SELECT COUNT(*) FROM session_consents WHERE id = 'orphan-consent'")
        )
    assert orphans == 0


def test_mysql_0012_is_rerunnable_after_partial_failure(
    migration_db: tuple[str, sa.Engine],
) -> None:
    """Повтор 0012 после сбоя на середине: таблицы уже созданы, миграция их не пересоздаёт."""
    name, engine = migration_db
    run_alembic(name, "upgrade", PRE_0012)
    with engine.begin() as connection:
        connection.execute(
            sa.text(
                "CREATE TABLE exam_staff (exam_id VARCHAR(36) NOT NULL, user_id VARCHAR(36) NOT "
                "NULL, role VARCHAR(16) NOT NULL, assigned_by VARCHAR(36) NOT NULL, "
                "assigned_at DATETIME NOT NULL, PRIMARY KEY (exam_id, user_id))"
            )
        )
        connection.execute(sa.text("CREATE INDEX ix_exam_staff_user_id ON exam_staff (user_id)"))
    run_alembic(name, "upgrade", "head")
    assert version(engine) == HEAD
