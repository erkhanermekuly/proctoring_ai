"""Организация, подразделения, группы, tenants (ТЗ §4, §10)."""

from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_org_departments_groups(client, admin_headers, teacher_headers, student_headers):
    r = await client.get("/api/v1/organizations/me", headers=student_headers)
    assert r.status_code == 200 and r.json()["slug"] == "university"
    assert (await client.patch("/api/v1/organizations/me", json={"timezone": "Asia/Astana"}, headers=teacher_headers)).status_code == 403
    r = await client.patch("/api/v1/organizations/me", json={"timezone": "Asia/Astana", "settings": {"support_email": "help@example.edu"}}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["timezone"] == "Asia/Astana"
    # tenants — только SaaS/super_admin
    assert (await client.get("/api/v1/organizations", headers=admin_headers)).status_code == 403

    # departments
    assert (await client.post("/api/v1/organizations/departments", json={"name": "Факультет ИТ", "code": "FIT"}, headers=teacher_headers)).status_code == 403
    r = await client.post("/api/v1/organizations/departments", json={"name": "Факультет ИТ", "code": "FIT"}, headers=admin_headers)
    assert r.status_code == 201, r.text
    dep_id = r.json()["id"]
    assert (await client.post("/api/v1/organizations/departments", json={"name": "Дубль", "code": "FIT"}, headers=admin_headers)).status_code == 409
    r = await client.post("/api/v1/organizations/departments", json={"name": "Кафедра ИС", "parent_id": dep_id}, headers=admin_headers)
    child = r.json()["id"]
    assert (await client.patch(f"/api/v1/organizations/departments/{child}", json={"parent_id": child}, headers=admin_headers)).status_code == 422
    r = await client.get("/api/v1/organizations/departments", headers=teacher_headers)
    assert {d["id"] for d in r.json()} >= {dep_id, child}

    # groups + members
    r = await client.post("/api/v1/organizations/groups", json={"name": "ИС-22", "code": "IS-22", "department_id": dep_id}, headers=admin_headers)
    assert r.status_code == 201, r.text
    gid = r.json()["id"]
    assert (await client.post("/api/v1/organizations/groups", json={"name": "x", "code": "IS-22"}, headers=admin_headers)).status_code == 409
    r = await client.get("/api/v1/users?role=student&page_size=5", headers=admin_headers)
    student_ids = [u["id"] for u in r.json()["items"][:2]]
    r = await client.post(f"/api/v1/organizations/groups/{gid}/members", json={"user_ids": student_ids}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["data"]["added"] == 2
    r = await client.get(f"/api/v1/organizations/groups/{gid}/members", headers=teacher_headers)
    assert len(r.json()) == 2
    r = await client.get(f"/api/v1/organizations/groups/{gid}", headers=teacher_headers)
    assert r.json()["member_count"] == 2
    r = await client.delete(f"/api/v1/organizations/groups/{gid}/members/{student_ids[0]}", headers=admin_headers)
    assert r.status_code == 200
    assert (await client.delete(f"/api/v1/organizations/groups/{gid}/members/{student_ids[0]}", headers=admin_headers)).status_code == 404
    r = await client.get("/api/v1/organizations/groups?search=IS-22", headers=admin_headers)
    assert r.json()["total"] == 1 and r.json()["items"][0]["member_count"] == 1
    r = await client.patch(f"/api/v1/organizations/groups/{gid}", json={"name": "ИС-22 (обн.)"}, headers=admin_headers)
    assert r.json()["name"] == "ИС-22 (обн.)"
    assert (await client.delete(f"/api/v1/organizations/groups/{gid}", headers=admin_headers)).status_code == 200
    assert (await client.get(f"/api/v1/organizations/groups/{gid}", headers=admin_headers)).status_code == 404
    assert (await client.delete(f"/api/v1/organizations/departments/{child}", headers=admin_headers)).status_code == 200
