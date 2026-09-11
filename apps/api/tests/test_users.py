"""Пользователи, роли, импорт CSV, аудит (ТЗ §4, §10)."""

from __future__ import annotations

import pytest


@pytest.mark.asyncio
async def test_users_crud_roles_and_rbac(client, admin_headers, teacher_headers, student_headers):
    # RBAC: студент не видит список, преподаватель читает, но не создаёт
    assert (await client.get("/api/v1/users", headers=student_headers)).status_code == 403
    assert (await client.get("/api/v1/users", headers=teacher_headers)).status_code == 200
    assert (await client.post("/api/v1/users", json={"email": "x@example.edu", "full_name": "X"}, headers=teacher_headers)).status_code == 403

    r = await client.post("/api/v1/users", json={"email": "new.student@example.edu", "full_name": "Новый Студент", "password": "Temp-Pass-123!", "roles": ["student"], "student_id": "S9001"}, headers=admin_headers)
    assert r.status_code == 201, r.text
    uid = r.json()["id"]
    assert r.json()["roles"] == ["student"] and "password" not in r.text
    assert (await client.post("/api/v1/users", json={"email": "new.student@example.edu", "full_name": "Дубль"}, headers=admin_headers)).status_code == 409

    r = await client.get("/api/v1/users?role=student&search=S9001", headers=admin_headers)
    assert r.status_code == 200 and r.json()["total"] == 1 and r.json()["items"][0]["id"] == uid
    r = await client.get("/api/v1/users?group=IS-21", headers=admin_headers)
    assert r.json()["total"] >= 3

    r = await client.patch(f"/api/v1/users/{uid}", json={"full_name": "Обновлённый Студент", "locale": "kk"}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["locale"] == "kk"
    r = await client.post(f"/api/v1/users/{uid}/roles", json={"add": ["proctor"], "remove": []}, headers=admin_headers)
    assert r.status_code == 200 and r.json()["roles"] == ["proctor", "student"]
    r = await client.post(f"/api/v1/users/{uid}/roles", json={"add": [], "remove": ["proctor", "student"]}, headers=admin_headers)
    assert r.status_code == 422  # должна остаться хотя бы одна роль
    assert (await client.post(f"/api/v1/users/{uid}/roles", json={"add": ["proctor"]}, headers=teacher_headers)).status_code == 403

    r = await client.post(f"/api/v1/users/{uid}/deactivate?reason=test", headers=admin_headers)
    assert r.status_code == 200 and r.json()["is_active"] is False
    r = await client.post("/api/v1/auth/login", json={"email": "new.student@example.edu", "password": "Temp-Pass-123!"})
    assert r.status_code in (401, 403)
    r = await client.post(f"/api/v1/users/{uid}/activate", headers=admin_headers)
    assert r.json()["is_active"] is True
    r = await client.post(f"/api/v1/users/{uid}/reset-password", headers=admin_headers)
    assert r.status_code == 200 and len(r.json()["temporary_password"]) >= 12 and r.json()["must_change"]
    r = await client.get(f"/api/v1/users/{uid}/audit", headers=admin_headers)
    actions = {a["action"] for a in r.json()}
    assert {"user.create", "user.update", "user.roles_change", "user.deactivate", "user.activate", "user.password_reset"} <= actions
    assert all("password" not in str(a.get("new_values") or {}).lower() or "***" in str(a.get("new_values")) for a in r.json())


@pytest.mark.asyncio
async def test_users_import_csv(client, admin_headers):
    csv_data = "email;full_name;student_id;group_code;role\nimp1@example.edu;Импорт Один;S7001;IMP-1;student\nimp2@example.edu;Импорт Два;S7002;IMP-1,IS-21;teacher\nbad-email;Без email;;;student\nimp3@example.edu;Импорт Три;;;super_admin\n"
    r = await client.post("/api/v1/users/import", files={"file": ("users.csv", csv_data.encode("utf-8"), "text/csv")}, headers=admin_headers)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["created"] == 2 and body["groups_created"] == 1 and len(body["errors"]) == 2
    r = await client.get("/api/v1/users?group=IMP-1", headers=admin_headers)
    assert r.json()["total"] == 2
    # повторный импорт — обновление/пропуск, без дублей
    r = await client.post("/api/v1/users/import", files={"file": ("users.csv", csv_data.encode("utf-8"), "text/csv")}, headers=admin_headers)
    assert r.json()["created"] == 0 and r.json()["updated"] + r.json()["skipped"] == 2
    r = await client.post("/api/v1/users/import", files={"file": ("u.csv", b"name\nx\n", "text/csv")}, headers=admin_headers)
    assert r.status_code == 422
