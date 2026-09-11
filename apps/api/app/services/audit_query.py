"""Просмотр, экспорт и проверка целостности audit log (ТЗ §10, §22, §28; ADR-010 hash-chain)."""

from __future__ import annotations

import csv
import io
import json
from datetime import datetime
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from ..api.deps import CurrentUser
from ..core.audit import verify_chain, write_audit
from ..core.time import iso, utcnow
from ..models.admin import AuditLog

EXPORT_COLUMNS = ["seq", "created_at", "action", "object_type", "object_id", "actor_id", "actor_role", "ip", "user_agent", "correlation_id", "old_values", "new_values", "details", "prev_hash", "entry_hash"]
MAX_EXPORT = 50_000


def _filters(user: CurrentUser, *, action: str | None, object_type: str | None, object_id: str | None, actor_id: str | None, since: datetime | None, until: datetime | None, search: str | None):  # noqa: ANN202
    stmt = select(AuditLog).where(AuditLog.organization_id == user.organization_id)
    if action:
        stmt = stmt.where(AuditLog.action.like(f"{action[:-1]}%")) if action.endswith("*") else stmt.where(AuditLog.action == action)
    if object_type:
        stmt = stmt.where(AuditLog.object_type == object_type)
    if object_id:
        stmt = stmt.where(AuditLog.object_id == object_id)
    if actor_id:
        stmt = stmt.where(AuditLog.actor_id == actor_id)
    if since:
        stmt = stmt.where(AuditLog.created_at >= since)
    if until:
        stmt = stmt.where(AuditLog.created_at <= until)
    if search:
        like = f"%{search.strip()}%"
        stmt = stmt.where(or_(AuditLog.action.ilike(like), AuditLog.object_type.ilike(like), AuditLog.object_id.ilike(like), AuditLog.actor_id.ilike(like), AuditLog.correlation_id.ilike(like)))
    return stmt


async def list_audit(db: AsyncSession, user: CurrentUser, *, page: int = 1, page_size: int = 50, **filters: Any) -> tuple[list[AuditLog], int]:
    stmt = _filters(user, **filters)
    total = int((await db.execute(select(func.count()).select_from(stmt.subquery()))).scalar_one())
    rows = (await db.execute(stmt.order_by(AuditLog.created_at.desc(), AuditLog.seq.desc()).offset((page - 1) * page_size).limit(page_size))).scalars().all()
    return list(rows), total


def _row_dict(r: AuditLog) -> dict[str, Any]:
    return {c: (iso(getattr(r, c)) if c == "created_at" else getattr(r, c)) for c in EXPORT_COLUMNS}


async def export_audit(db: AsyncSession, user: CurrentUser, *, fmt: str, limit: int = MAX_EXPORT, **filters: Any) -> tuple[bytes, str, str]:
    """Возвращает (содержимое, content_type, имя файла); экспорт аудируется (ТЗ §22)."""
    stmt = _filters(user, **filters).order_by(AuditLog.created_at, AuditLog.seq).limit(min(limit, MAX_EXPORT))
    rows = [_row_dict(r) for r in (await db.execute(stmt)).scalars().all()]
    stamp = utcnow().strftime("%Y%m%dT%H%M%SZ")
    if fmt == "csv":
        buf = io.StringIO()
        w = csv.DictWriter(buf, fieldnames=EXPORT_COLUMNS, lineterminator="\n")
        w.writeheader()
        for row in rows:
            w.writerow({k: (json.dumps(v, ensure_ascii=False, default=str) if isinstance(v, dict | list) else v) for k, v in row.items()})
        content, ctype, name = buf.getvalue().encode("utf-8-sig"), "text/csv; charset=utf-8", f"audit-{stamp}.csv"
    else:
        content, ctype, name = json.dumps({"exported_at": iso(utcnow()), "organization_id": user.organization_id, "count": len(rows), "items": rows}, ensure_ascii=False, default=str, indent=2).encode("utf-8"), "application/json", f"audit-{stamp}.json"
    await write_audit(db, action="audit.export", object_type="audit_log", object_id=None, actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, details={"format": fmt, "count": len(rows), "filters": {k: (iso(v) if isinstance(v, datetime) else v) for k, v in filters.items() if v}}, ip=user.ip, user_agent=user.user_agent)
    return content, ctype, name


async def verify(db: AsyncSession, user: CurrentUser, *, limit: int = 100_000) -> dict[str, Any]:
    rows = list((await db.execute(select(AuditLog).where(AuditLog.organization_id == user.organization_id).order_by(AuditLog.created_at, AuditLog.seq).limit(limit))).scalars().all())
    ok, idx = verify_chain(rows)
    return {"ok": ok, "checked": len(rows), "first_seq": rows[0].seq if rows else None, "last_seq": rows[-1].seq if rows else None, "broken_at_seq": rows[idx].seq if idx is not None else None, "verified_at": utcnow()}
