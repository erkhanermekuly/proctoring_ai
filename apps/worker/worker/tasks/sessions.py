"""Watchdog сессий: offline (ТЗ §23) и серверный дедлайн."""

from __future__ import annotations

from worker.celery_app import celery_app
from worker.tasks._async import run_with_db


@celery_app.task(name="worker.tasks.sessions.offline_watchdog")
def offline_watchdog() -> dict:
    from app.services.session_runtime import offline_watchdog as _wd

    return run_with_db(_wd)


@celery_app.task(name="worker.tasks.sessions.deadline_watchdog")
def deadline_watchdog() -> dict:
    from app.services.session_runtime import deadline_watchdog as _wd

    async def _run(db):  # noqa: ANN001, ANN202
        return {"auto_submitted": await _wd(db)}

    return run_with_db(_run)
