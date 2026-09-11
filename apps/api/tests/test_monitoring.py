"""Мониторинг сервисов, очередей, хранилища (ТЗ §10, §25) — безопасно без Redis/MinIO."""

from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_monitoring_endpoints(client, admin_headers, teacher_headers):
    for path in ("status", "storage", "queues", "sync-jobs"):
        assert (await client.get(f"/api/v1/monitoring/{path}", headers=teacher_headers)).status_code == 403
    r = await client.get("/api/v1/monitoring/status", headers=admin_headers)
    assert r.status_code == 200, r.text
    comps = {c["name"]: c for c in r.json()["components"]}
    assert comps["database"]["status"] == "ok" and comps["redis"]["status"] == "not_configured" and comps["storage"]["status"] == "skipped"
    assert r.json()["status"] == "ok" and r.json()["active_sessions"] >= 0 and r.json()["version"]
    r = await client.get("/api/v1/monitoring/storage", headers=admin_headers)
    assert r.status_code == 200 and {b["name"] for b in r.json()["buckets"]} == {"evidence", "exports", "temp", "avatars"} and "by_kind" in r.json()["media"] and r.json()["retention"]
    r = await client.get("/api/v1/monitoring/queues", headers=admin_headers)
    assert r.status_code == 200 and {q["queue"] for q in r.json()["queues"]} >= {"sync", "notifications", "media"} and "notifications_pending" in r.json()["backlog"]
    r = await client.get("/api/v1/monitoring/sync-jobs", headers=admin_headers)
    assert r.status_code == 200 and isinstance(r.json(), list)
