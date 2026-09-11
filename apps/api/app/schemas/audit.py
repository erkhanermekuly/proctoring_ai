"""Схемы audit log (ТЗ §22, §28: actor, action, object, old/new, IP/device, timestamp, hash-chain)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel

from .common import ORMModel


class AuditLogOut(ORMModel):
    seq: int
    organization_id: str | None = None
    actor_id: str | None = None
    actor_role: str | None = None
    action: str
    object_type: str
    object_id: str | None = None
    old_values: dict[str, Any] | None = None
    new_values: dict[str, Any] | None = None
    details: dict[str, Any] | None = None
    ip: str | None = None
    user_agent: str | None = None
    device: dict[str, Any] | None = None
    correlation_id: str | None = None
    created_at: datetime
    prev_hash: str | None = None
    entry_hash: str


class AuditVerifyOut(BaseModel):
    ok: bool
    checked: int
    first_seq: int | None = None
    last_seq: int | None = None
    broken_at_seq: int | None = None
    verified_at: datetime
