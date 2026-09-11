"""Health/readiness (для Kubernetes probes и Compose healthcheck)."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.config import settings
from ...core.db import get_db
from ...core.redis import redis_ping
from ...core.time import utcnow

router = APIRouter(tags=["health"])


@router.get("/health")
async def health() -> dict:
    return {"status": "ok", "version": settings.app_version, "env": settings.app_env, "server_time": utcnow()}


@router.get("/ready")
async def ready(db: AsyncSession = Depends(get_db, scope="function")) -> dict:
    db_ok = True
    try:
        await db.execute(text("SELECT 1"))
    except Exception:  # noqa: BLE001
        db_ok = False
    redis_ok = await redis_ping()
    return {"status": "ok" if db_ok else "degraded", "database": db_ok, "redis": redis_ok, "server_time": utcnow()}


@router.get("/time")
async def server_time() -> dict:
    """Серверное время — источник истины для таймера (ТЗ §11, §23)."""
    return {"server_time": utcnow()}
