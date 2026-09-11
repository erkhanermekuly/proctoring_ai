"""Celery application. Очереди: celery (default), media, sync, notifications, risk."""

from __future__ import annotations

from celery import Celery
from celery.schedules import crontab
from kombu import Queue

from app.core.config import settings

celery_app = Celery(
    "proctoring",
    broker=settings.celery_broker_url or settings.redis_url or "redis://localhost:6379/1",
    backend=settings.celery_result_backend or settings.redis_url or "redis://localhost:6379/2",
    include=[
        "worker.tasks.media",
        "worker.tasks.retention",
        "worker.tasks.sync",
        "worker.tasks.notifications",
        "worker.tasks.risk",
        "worker.tasks.sessions",
    ],
)
celery_app.conf.update(
    task_serializer="json",
    accept_content=["json"],
    result_serializer="json",
    timezone="UTC",
    enable_utc=True,
    task_acks_late=True,
    task_reject_on_worker_lost=True,
    worker_prefetch_multiplier=1,
    task_default_queue="celery",
    task_queues=(Queue("celery"), Queue("media"), Queue("sync"), Queue("notifications"), Queue("risk")),
    task_routes={
        "worker.tasks.media.*": {"queue": "media"},
        "worker.tasks.sync.*": {"queue": "sync"},
        "worker.tasks.notifications.*": {"queue": "notifications"},
        "worker.tasks.risk.*": {"queue": "risk"},
    },
    beat_schedule={
        "retention-cleanup-nightly": {"task": "worker.tasks.retention.apply_retention", "schedule": crontab(hour=2, minute=30)},
        "session-offline-watchdog": {"task": "worker.tasks.sessions.offline_watchdog", "schedule": 15.0},
        "session-deadline-watchdog": {"task": "worker.tasks.sessions.deadline_watchdog", "schedule": 30.0},
        "media-verify-pending": {"task": "worker.tasks.media.verify_pending_uploads", "schedule": 60.0},
        "notifications-dispatch": {"task": "worker.tasks.notifications.dispatch_pending", "schedule": 20.0},
        "integrations-scheduled-sync": {"task": "worker.tasks.sync.run_scheduled", "schedule": 300.0},
    },
)
