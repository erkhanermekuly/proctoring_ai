"""Мониторинг сервисов, очередей и хранилища (ТЗ §10, §25). Безопасен при недоступности Redis/MinIO/брокера."""

from __future__ import annotations

import asyncio
import time
from typing import Any

from sqlalchemy import func, or_, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core import metrics
from ..core.config import settings
from ..core.redis import get_redis
from ..core.states import MediaStatus, SessionStatus
from ..core.storage import storage
from ..core.time import utcnow
from ..models.admin import Notification, RetentionRule, SyncJob
from ..models.exam import ExamSession
from ..models.proctoring import MediaFile

QUEUES = ("celery", "media", "sync", "notifications", "risk")
CHECK_TIMEOUT_S = 3.0


async def _timed(coro) -> tuple[Any, float]:  # noqa: ANN001
    t0 = time.perf_counter()
    try:
        res = await asyncio.wait_for(coro, timeout=CHECK_TIMEOUT_S)
    except Exception:  # noqa: BLE001
        res = None
    return res, round((time.perf_counter() - t0) * 1000, 1)


async def _db_check(db: AsyncSession) -> dict[str, Any]:
    t0 = time.perf_counter()
    try:
        await db.execute(text("SELECT 1"))
        return {"name": "database", "status": "ok", "latency_ms": round((time.perf_counter() - t0) * 1000, 1)}
    except Exception as exc:  # noqa: BLE001
        return {"name": "database", "status": "down", "detail": type(exc).__name__}


async def _redis_check() -> dict[str, Any]:
    r = get_redis()
    if r is None:
        return {"name": "redis", "status": "not_configured"}
    ok, ms = await _timed(r.ping())
    return {"name": "redis", "status": "ok" if ok else "down", "latency_ms": ms}


async def _storage_check() -> dict[str, Any]:
    if settings.is_test:
        return {"name": "storage", "status": "skipped", "detail": "проверка MinIO отключена в тестовом окружении"}
    ok, ms = await _timed(storage.healthy())
    return {"name": "storage", "status": "ok" if ok else "down", "latency_ms": ms, "detail": None if ok else "MinIO недоступен"}


def _broker_check() -> dict[str, Any]:
    if settings.is_test or not settings.broker_url:
        return {"name": "broker", "status": "not_configured", "detail": "задачи выполняются inline"}
    return {"name": "broker", "status": "ok" if get_redis() is not None else "unknown", "detail": "Celery broker (Redis)"}


async def status(db: AsyncSession, user: CurrentUser) -> dict[str, Any]:
    components = [await _db_check(db), await _redis_check(), await _storage_check(), _broker_check()]
    by_status = {str(k.value if hasattr(k, "value") else k): int(v) for k, v in (await db.execute(select(ExamSession.status, func.count()).where(ExamSession.organization_id == user.organization_id).group_by(ExamSession.status))).all()}
    active = by_status.get(SessionStatus.IN_PROGRESS.value, 0) + by_status.get(SessionStatus.TEMP_OFFLINE.value, 0)
    ws = None
    try:
        ws = int(sum(s.get() for s in metrics.ws_connections._metrics.values()))  # noqa: SLF001
    except Exception:  # noqa: BLE001
        ws = None
    overall = "ok" if all(c["status"] in ("ok", "skipped", "not_configured") for c in components) else ("down" if components[0]["status"] == "down" else "degraded")
    return {"status": overall, "version": settings.app_version, "environment": settings.app_env, "server_time": utcnow(), "components": components, "active_sessions": active, "ws_connections": ws, "sessions_by_status": by_status}


async def storage_status(db: AsyncSession, user: CurrentUser) -> dict[str, Any]:
    healthy = False if settings.is_test else bool((await _timed(storage.healthy()))[0])
    buckets = []
    for name, bucket in storage.buckets.items():
        used = None
        if healthy:
            used, _ = await _timed(storage.bucket_usage(bucket, f"tenant/{user.organization_id}/" if name == "evidence" else ""))
            if used is not None:
                metrics.minio_capacity_used.labels(bucket).set(int(used))
        buckets.append({"name": name, "bucket": bucket, "used_bytes": used, "status": "ok" if healthy else ("skipped" if settings.is_test else "down")})
    org = user.organization_id
    by_kind = (await db.execute(select(MediaFile.media_kind, func.count(), func.coalesce(func.sum(MediaFile.size_bytes), 0)).where(MediaFile.organization_id == org, MediaFile.deleted_at.is_(None)).group_by(MediaFile.media_kind))).all()
    by_status = (await db.execute(select(MediaFile.status, func.count()).where(MediaFile.organization_id == org).group_by(MediaFile.status))).all()
    media = {
        "by_kind": {k: {"count": int(c), "bytes": int(b or 0)} for k, c, b in by_kind},
        "by_status": {str(s.value if hasattr(s, "value") else s): int(c) for s, c in by_status},
        "pending_uploads": int(sum(c for s, c in by_status if (s.value if hasattr(s, "value") else s) == MediaStatus.PENDING.value)),
        "legal_hold": int((await db.execute(select(func.count()).select_from(MediaFile).where(MediaFile.organization_id == org, MediaFile.legal_hold.is_(True)))).scalar_one() or 0),
        "expired_pending_cleanup": int((await db.execute(select(func.count()).select_from(MediaFile).where(MediaFile.organization_id == org, MediaFile.deleted_at.is_(None), MediaFile.retention_until < utcnow()))).scalar_one() or 0),
    }
    rules = (await db.execute(select(RetentionRule).where(or_(RetentionRule.organization_id == org, RetentionRule.organization_id.is_(None))))).scalars().all()
    retention = [{"target": r.target, "days": r.days, "scope": "organization" if r.organization_id else "global"} for r in rules]
    return {"storage": "ok" if healthy else ("skipped" if settings.is_test else "down"), "endpoint_configured": bool(settings.minio_endpoint), "buckets": buckets, "media": media, "retention": retention}


async def queues_status(db: AsyncSession, user: CurrentUser) -> dict[str, Any]:
    r = get_redis()
    queues = []
    broker = "not_configured"
    if r is not None and not settings.is_test:
        broker = "ok"
        for q in QUEUES:
            depth, _ = await _timed(r.llen(q))
            if depth is None:
                broker = "down"
            else:
                metrics.celery_queue_depth.labels(q).set(int(depth))
            queues.append({"queue": q, "depth": int(depth) if depth is not None else None})
    else:
        queues = [{"queue": q, "depth": None} for q in QUEUES]
    org = user.organization_id
    backlog = {
        "notifications_pending": int((await db.execute(select(func.count()).select_from(Notification).where(Notification.organization_id == org, Notification.status == "pending"))).scalar_one() or 0),
        "notifications_failed": int((await db.execute(select(func.count()).select_from(Notification).where(Notification.organization_id == org, Notification.status == "failed"))).scalar_one() or 0),
        "sync_jobs_queued": int((await db.execute(select(func.count()).select_from(SyncJob).where(SyncJob.organization_id == org, SyncJob.status == "queued"))).scalar_one() or 0),
        "sync_jobs_running": int((await db.execute(select(func.count()).select_from(SyncJob).where(SyncJob.organization_id == org, SyncJob.status == "running"))).scalar_one() or 0),
        "media_pending_verify": int((await db.execute(select(func.count()).select_from(MediaFile).where(MediaFile.organization_id == org, MediaFile.status == MediaStatus.UPLOADED))).scalar_one() or 0),
    }
    return {"broker": broker, "queues": queues, "backlog": backlog}


async def sync_jobs(db: AsyncSession, user: CurrentUser, *, status_filter: str | None = None, limit: int = 100) -> list[SyncJob]:
    stmt = select(SyncJob).where(SyncJob.organization_id == user.organization_id)
    if status_filter:
        stmt = stmt.where(SyncJob.status == status_filter)
    return list((await db.execute(stmt.order_by(SyncJob.created_at.desc()).limit(limit))).scalars().all())
