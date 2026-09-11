"""Audit log с hash-chain (неизменяемая история, ТЗ §22, §28)."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from ..models.admin import AuditLog
from .logging import correlation_id_var, scrub
from .time import iso, utcnow


def _canonical(payload: dict[str, Any]) -> str:
    return json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"), default=str)


async def write_audit(
    db: AsyncSession,
    *,
    action: str,
    object_type: str,
    object_id: str | None,
    actor_id: str | None,
    organization_id: str | None,
    actor_role: str | None = None,
    old_values: dict[str, Any] | None = None,
    new_values: dict[str, Any] | None = None,
    ip: str | None = None,
    user_agent: str | None = None,
    device: dict[str, Any] | None = None,
    details: dict[str, Any] | None = None,
) -> AuditLog:
    """Записывает аудит-событие, связывая его хэшем с предыдущим в той же организации."""
    prev = (
        await db.execute(
            select(AuditLog.entry_hash)
            .where(AuditLog.organization_id == organization_id)
            .order_by(AuditLog.created_at.desc(), AuditLog.seq.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    now = utcnow()
    body = {
        "action": action,
        "object_type": object_type,
        "object_id": object_id,
        "actor_id": actor_id,
        "actor_role": actor_role,
        "organization_id": organization_id,
        "old_values": scrub(old_values) if old_values else None,
        "new_values": scrub(new_values) if new_values else None,
        "details": scrub(details) if details else None,
        "ip": ip,
        "created_at": iso(now),
        "prev_hash": prev,
    }
    entry_hash = hashlib.sha256(((prev or "") + _canonical(body)).encode("utf-8")).hexdigest()
    row = AuditLog(
        organization_id=organization_id,
        actor_id=actor_id,
        actor_role=actor_role,
        action=action,
        object_type=object_type,
        object_id=object_id,
        old_values=body["old_values"],
        new_values=body["new_values"],
        details=body["details"],
        ip=ip,
        user_agent=(user_agent or "")[:512] or None,
        device=device,
        correlation_id=correlation_id_var.get(),
        created_at=now,
        prev_hash=prev,
        entry_hash=entry_hash,
    )
    db.add(row)
    await db.flush()
    return row


def verify_chain(rows: list[AuditLog]) -> tuple[bool, int | None]:
    """Проверяет целостность цепочки; возвращает (ok, индекс первой повреждённой записи)."""
    prev: str | None = None
    for i, r in enumerate(rows):
        body = {
            "action": r.action,
            "object_type": r.object_type,
            "object_id": r.object_id,
            "actor_id": r.actor_id,
            "actor_role": r.actor_role,
            "organization_id": r.organization_id,
            "old_values": r.old_values,
            "new_values": r.new_values,
            "details": r.details,
            "ip": r.ip,
            "created_at": iso(r.created_at),
            "prev_hash": prev,
        }
        expected = hashlib.sha256(((prev or "") + _canonical(body)).encode("utf-8")).hexdigest()
        if r.prev_hash != prev or r.entry_hash != expected:
            return False, i
        prev = r.entry_hash
    return True, None
