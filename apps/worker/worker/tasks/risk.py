"""Пересчёт session risk (ТЗ §15)."""

from __future__ import annotations

from worker.celery_app import celery_app
from worker.tasks._async import run_with_db


@celery_app.task(name="worker.tasks.risk.recompute_session")
def recompute_session(session_id: str) -> dict:
    from app.services.risk import recompute_session_risk

    async def _run(db):  # noqa: ANN001, ANN202
        sr = await recompute_session_risk(db, session_id)
        return {"session_id": session_id, "score": sr.score if sr else None, "level": sr.level if sr else None}

    return run_with_db(_run)
