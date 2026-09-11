"""Доставка уведомлений (ТЗ §17 Notification): email/SMS через adapter layer, internal — сразу."""

from __future__ import annotations

from worker.celery_app import celery_app
from worker.tasks._async import run_with_db


@celery_app.task(name="worker.tasks.notifications.dispatch", bind=True, max_retries=5, default_retry_delay=60)
def dispatch(self, notification_id: str) -> dict:  # noqa: ANN001
    from app.services.notifications import deliver

    res = run_with_db(deliver, notification_id)
    if res.get("status") == "pending":  # доставка не удалась, попытки остались — повтор с задержкой
        raise self.retry(countdown=min(600, 60 * int(res.get("attempts", 1))))
    return res


@celery_app.task(name="worker.tasks.notifications.dispatch_pending")
def dispatch_pending(limit: int = 100) -> dict:
    """Периодический добор pending-уведомлений (например, поставленных без брокера)."""
    from app.services.notifications import deliver_pending

    return run_with_db(deliver_pending, limit=limit)
