"""Auth/RBAC/Audit foundation (Sprint 1, ТЗ §4, §22)."""

from __future__ import annotations

import pyotp
import pytest
from sqlalchemy import select

from app.bootstrap import DEMO_PASSWORD
from app.core.audit import verify_chain
from app.core.db import get_session_factory
from app.models import AuditLog, User


async def test_health_and_time(client):
    r = await client.get("/api/v1/health")
    assert r.status_code == 200 and r.json()["status"] == "ok"
    r = await client.get("/api/v1/time")
    assert r.json()["server_time"].endswith("Z") or "+00:00" in r.json()["server_time"]


async def test_login_success_and_me(client, login):
    tokens = await login(client, "student@example.edu", DEMO_PASSWORD)
    assert tokens["access_token"] and tokens["refresh_token"]
    r = await client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {tokens['access_token']}"})
    assert r.status_code == 200
    body = r.json()
    assert body["roles"] == ["student"]
    assert "sessions:take" in body["permissions"]
    assert "exams:write" not in body["permissions"]
    assert body["organization"]["slug"] == "university"


async def test_login_invalid_password(client):
    r = await client.post("/api/v1/auth/login", json={"email": "student@example.edu", "password": "wrong"})
    assert r.status_code == 401
    assert r.json()["error"]["code"] == "invalid_credentials"
    assert r.headers.get("x-correlation-id")


async def test_security_headers(client):
    r = await client.get("/api/v1/health")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert "frame-ancestors 'none'" in r.headers["content-security-policy"]
    assert r.headers["x-frame-options"] == "DENY"


async def test_refresh_rotation_and_reuse_detection(client, login):
    tokens = await login(client, "student2@example.edu", DEMO_PASSWORD)
    r1 = await client.post("/api/v1/auth/refresh", json={"refresh_token": tokens["refresh_token"]})
    assert r1.status_code == 200
    new_refresh = r1.json()["refresh_token"]
    assert new_refresh != tokens["refresh_token"]
    # повторное использование старого токена -> вся семья отозвана
    r2 = await client.post("/api/v1/auth/refresh", json={"refresh_token": tokens["refresh_token"]})
    assert r2.status_code == 401 and r2.json()["error"]["code"] == "refresh_reused"
    r3 = await client.post("/api/v1/auth/refresh", json={"refresh_token": new_refresh})
    assert r3.status_code == 401


async def test_unauthorized_without_token(client):
    r = await client.get("/api/v1/auth/me")
    assert r.status_code == 401


async def test_admin_requires_mfa_flow(client, login):
    tokens = await login(client, "admin@example.edu", "Admin-Pass-123!")
    if tokens.get("mfa_required"):
        pytest.skip("MFA уже включён другим тестом")
    assert tokens["mfa_setup_required"] is True
    headers = {"Authorization": f"Bearer {tokens['access_token']}"}
    setup = await client.post("/api/v1/auth/mfa/setup", headers=headers)
    secret = setup.json()["secret"]
    bad = await client.post("/api/v1/auth/mfa/enable", json={"code": "000000"}, headers=headers)
    assert bad.status_code == 403
    ok = await client.post("/api/v1/auth/mfa/enable", json={"code": pyotp.TOTP(secret).now()}, headers=headers)
    assert ok.status_code == 200 and len(ok.json()["recovery_codes"]) == 8
    tokens2 = await login(client, "admin@example.edu", "Admin-Pass-123!")
    assert tokens2["mfa_required"] and tokens2["mfa_token"]
    v = await client.post("/api/v1/auth/mfa/verify", json={"mfa_token": tokens2["mfa_token"], "code": pyotp.TOTP(secret).now()})
    assert v.status_code == 200
    me = await client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {v.json()['access_token']}"})
    assert me.json()["mfa_passed"] is True


async def test_admin_headers_fixture_has_mfa(admin_headers, client):
    me = await client.get("/api/v1/auth/me", headers=admin_headers)
    assert me.json()["mfa_passed"] is True and "admin" in me.json()["roles"]


async def test_logout_revokes_refresh(client, login):
    tokens = await login(client, "student3@example.edu", DEMO_PASSWORD)
    r = await client.post("/api/v1/auth/logout", json={"refresh_token": tokens["refresh_token"]}, headers={"Authorization": f"Bearer {tokens['access_token']}"})
    assert r.status_code == 200
    r2 = await client.post("/api/v1/auth/refresh", json={"refresh_token": tokens["refresh_token"]})
    assert r2.status_code == 401


async def test_audit_chain_integrity(client, login):
    await login(client, "student@example.edu", DEMO_PASSWORD)
    async with get_session_factory()() as db:
        org_id = (await db.execute(select(User.organization_id).where(User.email == "student@example.edu"))).scalar_one()
        rows = (await db.execute(select(AuditLog).where(AuditLog.organization_id == org_id).order_by(AuditLog.seq))).scalars().all()
        assert rows, "аудит логина должен быть записан"
        ok, idx = verify_chain(rows)
        assert ok, f"цепочка повреждена на {idx}"
        assert any(r.action == "auth.login" for r in rows)
        assert all(r.entry_hash and len(r.entry_hash) == 64 for r in rows)
