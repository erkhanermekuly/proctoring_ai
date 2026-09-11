"""Задачи синхронизации внешних систем (ТЗ §17 Worker, §19): Platonus, LDAP/AD, периодический запуск."""

from __future__ import annotations

from worker.celery_app import celery_app
from worker.tasks._async import run_with_db


def _job_out(job) -> dict:  # noqa: ANN001
    return {"job_id": job.id, "job_type": job.job_type, "status": job.status, "stats": {k: v for k, v in (job.stats or {}).items() if k != "params"}, "error": job.error}


@celery_app.task(name="worker.tasks.sync.run_platonus_sync", bind=True, max_retries=3, default_retry_delay=60)
def run_platonus_sync(self, job_id: str) -> dict:  # noqa: ANN001
    from app.services.integrations import run_platonus_sync as _run

    try:
        return _job_out(run_with_db(_run, job_id))
    except Exception as exc:  # noqa: BLE001 — ошибка инфраструктуры (БД); ошибки адаптера фиксируются в job.error
        raise self.retry(exc=exc) from exc


@celery_app.task(name="worker.tasks.sync.run_ldap_sync", bind=True, max_retries=3, default_retry_delay=60)
def run_ldap_sync(self, job_id: str) -> dict:  # noqa: ANN001
    from app.services.integrations import run_ldap_sync as _run

    try:
        return _job_out(run_with_db(_run, job_id))
    except Exception as exc:  # noqa: BLE001
        raise self.retry(exc=exc) from exc


@celery_app.task(name="worker.tasks.sync.run_scheduled")
def run_scheduled() -> dict:
    """Запуск подключений с schedule_cron (beat каждые 5 минут; не чаще раза в сутки на подключение)."""
    from app.services.integrations import run_scheduled as _run

    return run_with_db(_run)
