"""Настройки, retention, consent notice, сводка (ТЗ §10, §21, §22)."""

from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_settings_masking_and_retention(client, admin_headers, teacher_headers, student_headers):
    assert (await client.get("/api/v1/admin/settings", headers=teacher_headers)).status_code == 403
    r = await client.put("/api/v1/admin/settings", json={"settings": [{"key": "smtp.api_key", "value": "super-secret-value", "is_secret": True}, {"key": "ui.support_phone", "value": "+7 700 000 00 00"}]}, headers=admin_headers)
    assert r.status_code == 200, r.text
    by_key = {s["key"]: s for s in r.json()}
    assert by_key["smtp.api_key"]["value"] == "***" and by_key["ui.support_phone"]["value"] == {"value": "+7 700 000 00 00"}
    r = await client.get("/api/v1/admin/settings", headers=admin_headers)
    assert "super-secret-value" not in r.text and {s["key"] for s in r.json()} >= {"smtp.api_key", "ui.support_phone"}
    r = await client.get("/api/v1/audit?action=settings.update", headers=admin_headers)
    assert r.json()["total"] >= 1 and "super-secret-value" not in r.text

    r = await client.get("/api/v1/admin/retention", headers=admin_headers)
    assert r.status_code == 200 and {x["target"] for x in r.json()} >= {"evidence", "audit", "exports"}
    assert (await client.put("/api/v1/admin/retention", json={"rules": [{"target": "unknown", "days": 5}]}, headers=admin_headers)).status_code == 422
    assert (await client.put("/api/v1/admin/retention", json={"rules": [{"target": "evidence", "days": 0}]}, headers=admin_headers)).status_code == 422
    r = await client.put("/api/v1/admin/retention", json={"rules": [{"target": "evidence", "days": 45, "keep_confirmed_incidents": True, "legal_hold_days": 365}]}, headers=admin_headers)
    assert r.status_code == 200
    ev = next(x for x in r.json() if x["target"] == "evidence")
    assert ev["days"] == 45 and ev["scope"] == "organization"
    assert (await client.get("/api/v1/admin/retention", headers=student_headers)).status_code == 403


@pytest.mark.asyncio
async def test_consent_notice_and_summary(client, admin_headers, teacher_headers, student_headers):
    r = await client.get("/api/v1/admin/consent-notice", headers=student_headers)
    assert r.status_code == 200 and r.json()["text"]["ru"]
    assert (await client.put("/api/v1/admin/consent-notice", json={"version": "2026-10", "text": {"ru": "x"}}, headers=teacher_headers)).status_code == 403
    assert (await client.put("/api/v1/admin/consent-notice", json={"version": "2026-10", "text": {"en": "only en"}}, headers=admin_headers)).status_code == 422
    r = await client.put("/api/v1/admin/consent-notice", json={"version": "2026-10", "text": {"ru": "Новая редакция уведомления", "kk": "Жаңа редакция"}, "scopes": ["camera", "mic", "screen", "biometric"]}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["version"] == "2026-10" and r.json()["text"]["en"]  # en — из умолчания
    r = await client.get("/api/v1/admin/consent-notice", headers=student_headers)
    assert r.json()["version"] == "2026-10" and r.json()["scope"] == "organization"
    r = await client.get("/api/v1/admin/summary", headers=admin_headers)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["users"]["total"] >= 7 and body["ai_profiles"]["system"] == 3 and body["policies"]["templates"] == 4 and body["saas_mode"] is False
    assert (await client.get("/api/v1/admin/summary", headers=teacher_headers)).status_code == 403
