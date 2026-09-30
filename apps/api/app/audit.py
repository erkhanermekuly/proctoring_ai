from typing import Any

from fastapi import Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AuditLog


def add_audit_log(
    db: AsyncSession,
    *,
    request: Request | None,
    action: str,
    object_type: str,
    organization_id: str | None,
    actor_id: str | None = None,
    object_id: str | None = None,
    old_values: dict[str, Any] | None = None,
    new_values: dict[str, Any] | None = None,
    correlation_id: str | None = None,
) -> AuditLog:
    """Запись аудита. ``request`` может отсутствовать для системных действий (worker)."""
    ip_address = request.client.host if request and request.client else None
    user_agent = request.headers.get("user-agent", "")[:1000] if request else ""
    log = AuditLog(
        organization_id=organization_id,
        actor_id=actor_id,
        action=action,
        object_type=object_type,
        object_id=object_id,
        old_values=old_values,
        new_values=new_values,
        ip_address=ip_address,
        device_metadata=user_agent or None,
        correlation_id=(
            getattr(request.state, "correlation_id", None) if request else correlation_id
        ),
    )
    db.add(log)
    return log
