"""Retention policy медиа и журналов (ТЗ §10, §16, §21)."""

from __future__ import annotations

from datetime import timedelta

from sqlalchemy import delete, select

from worker.celery_app import celery_app
from worker.tasks._async import run_with_db


@celery_app.task(name="worker.tasks.retention.apply_retention")
def apply_retention() -> dict:
    from app.core.time import utcnow
    from app.models.admin import AuditLog, Notification, RetentionRule
    from app.models.proctoring import ProctoringEvent
    from app.services.media import apply_retention as media_retention

    async def _run(db):  # noqa: ANN001, ANN202
        now = utcnow()
        stats = {"media": await media_retention(db, now)}
        rules = {r.target: r.days for r in (await db.execute(select(RetentionRule).where(RetentionRule.organization_id.is_(None)))).scalars().all()}
        if rules.get("events"):
            res = await db.execute(delete(ProctoringEvent).where(ProctoringEvent.created_at < now - timedelta(days=rules["events"]), ProctoringEvent.incident_id.is_(None)))
            stats["events_deleted"] = res.rowcount
        if rules.get("notifications"):
            res = await db.execute(delete(Notification).where(Notification.created_at < now - timedelta(days=rules["notifications"])))
            stats["notifications_deleted"] = res.rowcount
        if rules.get("audit"):
            # аудит не удаляем физически (неизменяемая история, ТЗ §28) — только считаем кандидатов на архивирование
            cnt = (await db.execute(select(AuditLog.seq).where(AuditLog.created_at < now - timedelta(days=rules["audit"])).limit(1))).first()
            stats["audit_archive_candidates"] = 1 if cnt else 0
        return stats

    return run_with_db(_run)
