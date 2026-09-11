"""Схемы мониторинга сервисов, очередей и хранилища (ТЗ §10, §25)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, Field

from .common import ORMModel


class ComponentStatus(BaseModel):
    name: str
    status: str  # ok|degraded|down|skipped|not_configured
    detail: str | None = None
    latency_ms: float | None = None


class MonitoringStatus(BaseModel):
    status: str
    version: str
    environment: str
    server_time: datetime
    components: list[ComponentStatus]
    active_sessions: int
    ws_connections: int | None = None
    sessions_by_status: dict[str, int] = Field(default_factory=dict)


class BucketUsage(BaseModel):
    name: str
    bucket: str
    used_bytes: int | None = None
    status: str = "unknown"


class StorageStatus(BaseModel):
    storage: str
    endpoint_configured: bool
    buckets: list[BucketUsage]
    media: dict[str, Any]
    retention: list[dict[str, Any]]


class QueueDepth(BaseModel):
    queue: str
    depth: int | None = None


class QueuesStatus(BaseModel):
    broker: str
    queues: list[QueueDepth]
    backlog: dict[str, int]


class SyncJobOut(ORMModel):
    id: str
    organization_id: str
    connection_id: str
    job_type: str
    status: str
    celery_task_id: str | None = None
    idempotency_key: str | None = None
    requested_by: str | None = None
    started_at: datetime | None = None
    finished_at: datetime | None = None
    stats: dict[str, Any] | None = None
    error: str | None = None
    created_at: datetime
