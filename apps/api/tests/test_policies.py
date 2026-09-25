"""Политики прокторинга: версионирование, валидация, умолчания, RBAC (ТЗ §10, §22)."""

from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_policies_versioning_and_validation(client, admin_headers, teacher_headers, student_headers):
    r = await client.get("/api/v1/policies", headers=teacher_headers)
    assert r.status_code == 200 and {p["mode"] for p in r.json()} >= {"MANUAL", "HYBRID", "FULL_AI", "RECORDED_REVIEW"}
    template = next(p for p in r.json() if p["mode"] == "HYBRID" and p["is_template"])
    r = await client.get("/api/v1/policies/defaults", headers=teacher_headers)
    assert r.status_code == 200 and r.json()["default_mode"] == "HYBRID" and r.json()["defaults"]["HYBRID"]["id"] == template["id"]
    # пороги детекторов и чувствительность показывают, при каких значениях сработает слежение,
    # поэтому студенту политики недоступны (ТЗ §22, право policies:read)
    assert (await client.get("/api/v1/policies/defaults", headers=student_headers)).status_code == 403
    assert (await client.get("/api/v1/policies", headers=student_headers)).status_code == 403

    # RBAC и защита системного шаблона
    assert (await client.post("/api/v1/policies", json={"name": "x", "template_id": template["id"]}, headers=teacher_headers)).status_code == 403
    assert (await client.patch(f"/api/v1/policies/{template['id']}", json={"name": "hack"}, headers=admin_headers)).status_code == 403

    # валидация секций
    bad = {"name": "bad", "template_id": template["id"], "evidence": {"pre_seconds": 3, "post_seconds": 8, "retention_days": 90}}
    assert (await client.post("/api/v1/policies", json=bad, headers=admin_headers)).status_code == 422
    bad = {"name": "bad", "template_id": template["id"], "inference": {"min_fps": 1, "max_fps": 10}}
    assert (await client.post("/api/v1/policies", json=bad, headers=admin_headers)).status_code == 422
    bad = {"name": "bad", "template_id": template["id"], "detectors": {"unknown_detector": True}}
    assert (await client.post("/api/v1/policies", json=bad, headers=admin_headers)).status_code == 422
    bad = {"name": "bad", "template_id": template["id"], "evidence": {"pre_seconds": 8, "post_seconds": 8, "retention_days": 0}}
    assert (await client.post("/api/v1/policies", json=bad, headers=admin_headers)).status_code == 422

    r = await client.post("/api/v1/policies", json={"name": "Hybrid ВУЗ", "template_id": template["id"], "evidence": {"pre_seconds": 10, "post_seconds": 10, "retention_days": 30}}, headers=admin_headers)
    assert r.status_code == 201, r.text
    p1 = r.json()
    assert p1["version"] == "policy-1.0.0" and p1["evidence"]["retention_days"] == 30 and p1["detectors"] == template["detectors"] and p1["organization_id"]

    # PATCH → новая версия, старая остаётся неактивной
    r = await client.patch(f"/api/v1/policies/{p1['id']}", json={"thresholds": {"face_missing_seconds": 5}, "change_note": "мягче к пропаже лица"}, headers=admin_headers)
    assert r.status_code == 200, r.text
    p2 = r.json()
    assert p2["id"] != p1["id"] and p2["version"] == "policy-1.0.1" and p2["thresholds"]["face_missing_seconds"] == 5 and p2["evidence"]["retention_days"] == 30
    r = await client.get(f"/api/v1/policies/{p1['id']}", headers=admin_headers)
    assert r.json()["is_active"] is False
    assert (await client.patch(f"/api/v1/policies/{p1['id']}", json={"name": "old"}, headers=admin_headers)).status_code == 422
    r = await client.get("/api/v1/policies?include_inactive=true", headers=admin_headers)
    assert {p["id"] for p in r.json()} >= {p1["id"], p2["id"]}
    r = await client.get("/api/v1/policies", headers=admin_headers)
    assert p1["id"] not in {p["id"] for p in r.json()}

    # set-default → умолчание для режима HYBRID
    r = await client.post(f"/api/v1/policies/{p2['id']}/set-default", headers=admin_headers)
    assert r.status_code == 200 and r.json()["is_default"] is True
    r = await client.get("/api/v1/policies/defaults", headers=teacher_headers)
    assert r.json()["defaults"]["HYBRID"]["id"] == p2["id"]
    # версия при следующем изменении наследует is_default
    r = await client.patch(f"/api/v1/policies/{p2['id']}", json={"name": "Hybrid ВУЗ v3"}, headers=admin_headers)
    p3 = r.json()
    assert p3["version"] == "policy-1.0.2" and p3["is_default"] is True
    r = await client.delete(f"/api/v1/policies/{p3['id']}", headers=admin_headers)
    assert r.json()["is_active"] is False
    r = await client.get("/api/v1/policies/defaults", headers=teacher_headers)
    assert r.json()["defaults"]["HYBRID"]["id"] == template["id"]
    assert (await client.get("/api/v1/audit?action=policy.update", headers=admin_headers)).json()["total"] >= 2
