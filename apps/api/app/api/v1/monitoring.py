"""Мониторинг сервисов, очередей и хранилища для администратора (ТЗ §10, §25)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from ...core.db import get_db
from ...core.rbac import Perm
from ...schemas.monitoring import MonitoringStatus, QueuesStatus, StorageStatus, SyncJobOut
from ...services import monitoring as svc
from ..deps import CurrentUser, require

router = APIRouter(prefix="/monitoring", tags=["monitoring"])


@router.get("/status", response_model=MonitoringStatus)
async def status(user: CurrentUser = Depends(require(Perm.MONITORING_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> MonitoringStatus:
    return MonitoringStatus(**await svc.status(db, user))


@router.get("/storage", response_model=StorageStatus)
async def storage_status(user: CurrentUser = Depends(require(Perm.MONITORING_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> StorageStatus:
    return StorageStatus(**await svc.storage_status(db, user))


@router.get("/queues", response_model=QueuesStatus)
async def queues(user: CurrentUser = Depends(require(Perm.MONITORING_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> QueuesStatus:
    return QueuesStatus(**await svc.queues_status(db, user))


@router.get("/sync-jobs", response_model=list[SyncJobOut])
async def sync_jobs(status: str | None = None, limit: int = Query(100, ge=1, le=1000), user: CurrentUser = Depends(require(Perm.MONITORING_READ)), db: AsyncSession = Depends(get_db, scope="function")) -> list[SyncJobOut]:
    return [SyncJobOut.model_validate(j) for j in await svc.sync_jobs(db, user, status_filter=status, limit=limit)]
