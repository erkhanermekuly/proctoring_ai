"""Постановка задач Celery по имени (API не импортирует worker)."""

from __future__ import annotations

from typing import Any

from celery import Celery

from .config import settings

_celery: Celery | None = None


def _app() -> Celery | None:
    global _celery
    if settings.is_test or not settings.broker_url:
        return None
    if _celery is None:
        _celery = Celery("proctoring-api", broker=settings.celery_broker_url or settings.redis_url)
        _celery.conf.update(task_serializer="json", broker_connection_retry_on_startup=False, broker_connection_timeout=2)
    return _celery


def send_task(name: str, *, args: list[Any] | None = None, kwargs: dict[str, Any] | None = None, queue: str = "celery") -> str | None:
    app = _app()
    if app is None:
        return None
    try:
        res = app.send_task(name, args=args or [], kwargs=kwargs or {}, queue=queue)
        return res.id
    except Exception:  # noqa: BLE001 — брокер недоступен: задача будет подхвачена периодической проверкой
        return None
