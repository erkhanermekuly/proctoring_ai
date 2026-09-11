"""Локализация: переопределения строк ru/kk/en, публичный словарь (ТЗ §10, §27)."""

from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_localization_overrides(client, admin_headers, teacher_headers, student_headers):
    assert (await client.put("/api/v1/localization/ru", json={"strings": {"app.title": "x"}}, headers=teacher_headers)).status_code == 403
    assert (await client.put("/api/v1/localization/de", json={"strings": {"app.title": "x"}}, headers=admin_headers)).status_code == 422
    r = await client.put("/api/v1/localization/kk", json={"strings": {"app.title": "Прокторинг платформасы", "exam.start": "Емтиханды бастау"}}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["strings"]["app.title"] == "Прокторинг платформасы"
    # публичный доступ без токена, организация по slug
    r = await client.get("/api/v1/localization/kk", headers={"X-Organization": "university"})
    assert r.status_code == 200 and r.json()["strings"]["exam.start"] == "Емтиханды бастау" and r.json()["organization"] == "university"
    r = await client.get("/api/v1/localization/kk")
    assert r.status_code == 200 and r.json()["strings"]["app.title"]
    assert (await client.get("/api/v1/localization/xx")).status_code == 422
    r = await client.get("/api/v1/localization", headers=student_headers)
    assert r.status_code == 200 and r.json()["overrides"]["kk"]["app.title"] and r.json()["locales"] == ["ru", "kk", "en"]
    r = await client.delete("/api/v1/localization/kk/exam.start", headers=admin_headers)
    assert r.status_code == 200
    assert (await client.delete("/api/v1/localization/kk/exam.start", headers=admin_headers)).status_code == 404
    r = await client.get("/api/v1/localization/kk")
    assert "exam.start" not in r.json()["strings"]
    r = await client.get("/api/v1/audit?action=localization.update", headers=admin_headers)
    assert r.json()["total"] >= 1 and r.json()["items"][0]["new_values"]["app.title"]
