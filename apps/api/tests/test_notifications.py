"""Уведомления: рассылка, чтение, RBAC (ТЗ §17 Notification)."""

from __future__ import annotations

import pytest
from sqlalchemy import select

from app.core.db import get_session_factory
from app.models import User
from app.services.notifications import deliver_pending


@pytest.mark.asyncio
async def test_notifications_send_and_read(client, admin_headers, teacher_headers, student_headers):
    async with get_session_factory()() as db:
        st = (await db.execute(select(User).where(User.email == "student@example.edu"))).scalar_one()
    assert (await client.post("/api/v1/notifications/send", json={"user_ids": [st.id], "subject": "x", "body": "y"}, headers=teacher_headers)).status_code == 403
    assert (await client.post("/api/v1/notifications/send", json={"user_ids": [], "subject": "x", "body": "y"}, headers=admin_headers)).status_code == 422
    r = await client.post("/api/v1/notifications/send", json={"user_ids": [st.id], "channel": "internal", "subject": "Регламент экзамена", "body": "Проверьте камеру заранее."}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["queued"] == 1
    nid = r.json()["notification_ids"][0]
    r = await client.get("/api/v1/notifications?unread_only=true", headers=student_headers)
    assert r.status_code == 200 and any(n["id"] == nid for n in r.json()["items"])
    assert r.json()["items"][0]["subject"] == "Регламент экзамена"
    # доставка (worker/inline): internal → sent
    async with get_session_factory()() as db:
        stats = await deliver_pending(db)
        await db.commit()
        assert stats["processed"] >= 1
    r = await client.post(f"/api/v1/notifications/{nid}/read", headers=student_headers)
    assert r.status_code == 200 and r.json()["status"] == "read" and r.json()["read_at"]
    assert (await client.post(f"/api/v1/notifications/{nid}/read", headers=teacher_headers)).status_code == 404  # чужое уведомление
    r = await client.post("/api/v1/notifications/send", json={"group_ids": ["nope"], "user_ids": [st.id], "channel": "email", "subject": "Email", "body": "Текст"}, headers=admin_headers)
    assert r.status_code == 200
    r = await client.post("/api/v1/notifications/read-all", headers=student_headers)
    assert r.status_code == 200 and r.json()["data"]["updated"] >= 1
    r = await client.get("/api/v1/notifications?unread_only=true", headers=student_headers)
    assert r.json()["total"] == 0
    assert (await client.get("/api/v1/audit?action=notifications.send", headers=admin_headers)).json()["total"] >= 2
