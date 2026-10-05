"""Связи «экзамен ↔ группа» для назначений, сделанных до появления exam_group_assignments.

Источник — журнал аудита: записи exam.assigned хранят group_ids, доп. время и приспособления.
Связь создаётся, если экзамен и группа ещё существуют, экзамен не в архиве и связи ещё нет.
Автор связи — актор записи аудита (без него запись пропускается).

Revision ID: 20261008_0021
Revises: 20261007_0020
"""

import json
import uuid
from datetime import UTC, datetime

import sqlalchemy as sa
from alembic import op

revision = "20261008_0021"
down_revision = "20261007_0020"
branch_labels = None
depends_on = None


def _as_dict(value: object) -> dict:
    if isinstance(value, dict):
        return value
    if isinstance(value, (str, bytes)):
        try:
            parsed = json.loads(value)
        except ValueError:
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return {}


def upgrade() -> None:
    bind = op.get_bind()
    # Через конструкции SQLAlchemy: имя таблицы groups — зарезервированное слово в MySQL 8.
    exams_t = sa.table("exams", sa.column("id", sa.String), sa.column("status", sa.String))
    groups_t = sa.table("groups", sa.column("id", sa.String))
    audit_t = sa.table(
        "audit_logs",
        sa.column("organization_id", sa.String),
        sa.column("actor_id", sa.String),
        sa.column("object_id", sa.String),
        sa.column("action", sa.String),
        sa.column("new_values", sa.JSON),
        sa.column("created_at", sa.DateTime(timezone=True)),
    )
    exams = {
        row.id: row.status
        for row in bind.execute(sa.select(exams_t.c.id, exams_t.c.status)).fetchall()
    }
    groups = {row.id for row in bind.execute(sa.select(groups_t.c.id)).fetchall()}
    table = sa.table(
        "exam_group_assignments",
        sa.column("id", sa.String),
        sa.column("organization_id", sa.String),
        sa.column("exam_id", sa.String),
        sa.column("group_id", sa.String),
        sa.column("assigned_by", sa.String),
        sa.column("assigned_at", sa.DateTime(timezone=True)),
        sa.column("extra_time_minutes", sa.Integer),
        sa.column("accommodations_json", sa.JSON),
    )
    existing = {
        (row.exam_id, row.group_id)
        for row in bind.execute(sa.select(table.c.exam_id, table.c.group_id)).fetchall()
    }
    entries = bind.execute(
        sa.select(
            audit_t.c.organization_id,
            audit_t.c.actor_id,
            audit_t.c.object_id,
            audit_t.c.new_values,
            audit_t.c.created_at,
        )
        .where(audit_t.c.action == "exam.assigned")
        .order_by(audit_t.c.created_at)
    ).fetchall()
    rows = []
    for entry in entries:
        exam_id, actor_id = entry.object_id, entry.actor_id
        if not exam_id or not actor_id or not entry.organization_id:
            continue
        if exams.get(exam_id) in (None, "ARCHIVED"):
            continue
        values = _as_dict(entry.new_values)
        group_ids = values.get("group_ids") or []
        if not isinstance(group_ids, list):
            continue
        for group_id in group_ids:
            if not isinstance(group_id, str) or group_id not in groups:
                continue
            if (exam_id, group_id) in existing:
                continue
            existing.add((exam_id, group_id))
            extra = values.get("extra_time_minutes")
            rows.append(
                {
                    "id": str(uuid.uuid4()),
                    "organization_id": entry.organization_id,
                    "exam_id": exam_id,
                    "group_id": group_id,
                    "assigned_by": actor_id,
                    "assigned_at": entry.created_at or datetime.now(UTC),
                    "extra_time_minutes": int(extra) if isinstance(extra, int) else 0,
                    "accommodations_json": values.get("accommodations"),
                }
            )
    if rows:
        op.bulk_insert(table, rows)


def downgrade() -> None:
    # Связи — производные данные; при откате таблица остаётся (её удаляет 20261007_0020).
    pass
