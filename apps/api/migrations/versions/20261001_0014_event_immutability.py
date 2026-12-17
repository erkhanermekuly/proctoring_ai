"""Неизменяемость журнала событий прокторинга и индекс для очистки refresh-токенов.

- proctoring_events: запрет UPDATE/DELETE триггерами (как audit_logs, answer_revisions,
  incident_reviews) — «неизменяемая история событий» (ТЗ §28). Приложение события только
  добавляет; исправления оформляются новыми событиями и решениями по инцидентам.
- refresh_tokens.expires_at: индекс для пакетного удаления истёкших токенов worker'ом
  (ротация создаёт новую строку при каждом обновлении access-токена).
- risk_snapshots(session_id, created_at): последний снимок сессии при каждой пачке событий
  (ограничение частоты снимков) без сортировки всех снимков сессии.

Revision ID: 20261001_0014
Revises: 20260930_0013
"""

from alembic import op

revision = "20261001_0014"
down_revision = "20260930_0013"
branch_labels = None
depends_on = None


IMMUTABLE = "SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'proctoring_events are immutable'"


def upgrade() -> None:
    op.create_index("ix_refresh_tokens_expires", "refresh_tokens", ["expires_at"])
    op.create_index(
        "ix_risk_snapshots_session_created", "risk_snapshots", ["session_id", "created_at"]
    )
    if op.get_bind().dialect.name == "mysql":
        op.execute(
            "CREATE TRIGGER proctoring_events_no_update BEFORE UPDATE ON proctoring_events "
            f"FOR EACH ROW {IMMUTABLE}"
        )
        op.execute(
            "CREATE TRIGGER proctoring_events_no_delete BEFORE DELETE ON proctoring_events "
            f"FOR EACH ROW {IMMUTABLE}"
        )


def downgrade() -> None:
    if op.get_bind().dialect.name == "mysql":
        op.execute("DROP TRIGGER IF EXISTS proctoring_events_no_delete")
        op.execute("DROP TRIGGER IF EXISTS proctoring_events_no_update")
    op.drop_index("ix_risk_snapshots_session_created", table_name="risk_snapshots")
    op.drop_index("ix_refresh_tokens_expires", table_name="refresh_tokens")
