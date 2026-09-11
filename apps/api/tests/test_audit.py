"""Audit log: фильтры, экспорт, проверка hash-chain (ТЗ §22, §28, ADR-010)."""

from __future__ import annotations

import pytest
from sqlalchemy import select

from app.core.db import get_session_factory
from app.models import AuditLog


@pytest.mark.asyncio
async def test_audit_list_export_verify(client, admin_headers, teacher_headers):
    assert (await client.get("/api/v1/audit", headers=teacher_headers)).status_code == 403
    # создаём событие аудита и ищем его
    r = await client.post("/api/v1/organizations/departments", json={"name": "Аудит-деп", "code": "AUD"}, headers=admin_headers)
    dep_id = r.json()["id"]
    r = await client.get(f"/api/v1/audit?object_type=department&object_id={dep_id}", headers=admin_headers)
    assert r.status_code == 200 and r.json()["total"] == 1
    item = r.json()["items"][0]
    assert item["action"] == "department.create" and item["entry_hash"] and item["new_values"]["code"] == "AUD" and item["actor_role"] == "admin"
    r = await client.get("/api/v1/audit?action=department.*&page_size=5", headers=admin_headers)
    assert r.json()["total"] >= 1 and all(i["action"].startswith("department.") for i in r.json()["items"])
    r = await client.get("/api/v1/audit?search=AUD", headers=admin_headers)
    assert r.json()["total"] >= 0

    r = await client.get("/api/v1/audit/export?format=csv&object_type=department", headers=admin_headers)
    assert r.status_code == 200 and "attachment" in r.headers["content-disposition"] and "department.create" in r.text
    r = await client.get("/api/v1/audit/export?format=json&limit=10", headers=admin_headers)
    assert r.status_code == 200 and r.json()["count"] <= 10 and r.json()["items"][0]["entry_hash"]
    r = await client.get("/api/v1/audit?action=audit.export", headers=admin_headers)
    assert r.json()["total"] >= 2  # сам экспорт аудируется

    r = await client.get("/api/v1/audit/verify", headers=admin_headers)
    assert r.status_code == 200 and r.json()["ok"] is True and r.json()["checked"] > 10
    # подделка записи → цепочка сломана
    async with get_session_factory()() as db:
        row = (await db.execute(select(AuditLog).where(AuditLog.object_id == dep_id, AuditLog.action == "department.create"))).scalar_one()
        seq = row.seq
        row.new_values = {"code": "HACKED", "name": "x"}
        db.add(row)
        await db.commit()
    r = await client.get("/api/v1/audit/verify", headers=admin_headers)
    assert r.json()["ok"] is False and r.json()["broken_at_seq"] == seq
    async with get_session_factory()() as db:  # восстанавливаем, чтобы не мешать другим тестам
        row = (await db.execute(select(AuditLog).where(AuditLog.seq == seq))).scalar_one()
        row.new_values = {"name": "Аудит-деп", "code": "AUD", "parent_id": None, "external_id": None}
        db.add(row)
        await db.commit()
    assert (await client.get("/api/v1/audit/verify", headers=admin_headers)).json()["ok"] is True
