"""Интеграции: подключения без секретов, Platonus sync (inline без брокера), SSO OIDC, LTI, LDAP (ТЗ §19)."""

from __future__ import annotations

import uuid

import pytest


@pytest.mark.asyncio
async def test_connections_and_platonus_sync(client, admin_headers, teacher_headers):
    assert (await client.get("/api/v1/integrations/connections", headers=teacher_headers)).status_code == 403
    # секреты в config запрещены — только secret_ref
    r = await client.post("/api/v1/integrations/connections", json={"provider": "platonus", "name": "Platonus", "config": {"base_url": "https://platonus.example", "token": "abc"}}, headers=admin_headers)
    assert r.status_code == 422
    assert (await client.post("/api/v1/integrations/connections", json={"provider": "nope", "name": "x"}, headers=admin_headers)).status_code == 422
    r = await client.post("/api/v1/integrations/connections", json={"provider": "platonus", "name": "Platonus mock", "config": {"mock": True, "mock_students": 3}, "secret_ref": "env:PLATONUS_TOKEN"}, headers=admin_headers)
    assert r.status_code == 201, r.text
    conn = r.json()
    assert conn["has_secret"] is True and conn["status"] == "unknown"
    r = await client.post(f"/api/v1/integrations/connections/{conn['id']}/test", headers=admin_headers)
    assert r.status_code == 200 and r.json()["ok"] is True and r.json()["status"] == "ok"
    r = await client.patch(f"/api/v1/integrations/connections/{conn['id']}", json={"schedule_cron": "0 3 * * *"}, headers=admin_headers)
    assert r.json()["schedule_cron"] == "0 3 * * *"

    key = uuid.uuid4().hex
    r = await client.post("/api/v1/integrations/platonus/sync", json={"scope": "all"}, headers={**admin_headers, "Idempotency-Key": key})
    assert r.status_code == 200, r.text
    job = r.json()
    assert job["status"] == "done" and job["stats"]["students_created"] == 3 and job["stats"]["groups_created"] >= 1 and job["stats"]["courses_created"] + job["stats"]["courses_updated"] == 2 and job["stats"]["exams_created"] == 2, job
    r = await client.post("/api/v1/integrations/platonus/sync", json={"scope": "all"}, headers={**admin_headers, "Idempotency-Key": key})
    assert r.json()["id"] == job["id"]  # идемпотентность
    r = await client.post("/api/v1/integrations/platonus/sync", json={"scope": "students"}, headers=admin_headers)
    assert r.json()["stats"]["students_created"] == 0 and r.json()["stats"]["students_skipped"] + r.json()["stats"]["students_updated"] == 3
    r = await client.get("/api/v1/users?search=platonus1", headers=admin_headers)
    u = (await client.get(f"/api/v1/users/{r.json()['items'][0]['id']}", headers=admin_headers)).json()
    assert u["auth_provider"] == "platonus" and u["student_id"] == "P2026001" and u["roles"] == ["student"] and u["groups"]
    assert (await client.post("/api/v1/integrations/platonus/sync", json={"scope": "results"}, headers=admin_headers)).status_code == 422
    r = await client.get(f"/api/v1/integrations/sync-jobs?connection_id={conn['id']}", headers=admin_headers)
    assert r.json()["total"] >= 2
    r = await client.get(f"/api/v1/integrations/sync-jobs/{job['id']}", headers=admin_headers)
    assert r.status_code == 200 and r.json()["finished_at"]
    r = await client.get(f"/api/v1/integrations/connections/{conn['id']}", headers=admin_headers)
    assert r.json()["last_sync_at"] and r.json()["status"] == "ok"
    r = await client.get("/api/v1/audit?action=integration.sync", headers=admin_headers)
    assert r.json()["total"] >= 2
    # LDAP login без подключения → 404; sync без подключения → 404
    assert (await client.post("/api/v1/integrations/ldap/login", json={"username": "u", "password": "p"})).status_code == 404
    assert (await client.post("/api/v1/integrations/ldap/sync", headers=admin_headers)).status_code == 404


@pytest.mark.asyncio
async def test_sso_oidc_lti_saml(client, admin_headers):
    discovery = {"issuer": "https://idp.example", "authorization_endpoint": "https://idp.example/auth", "token_endpoint": "https://idp.example/token", "jwks_uri": "https://idp.example/jwks"}
    r = await client.post("/api/v1/integrations/connections", json={"provider": "oidc", "name": "Университетский SSO", "config": {"issuer": "https://idp.example", "client_id": "proctoring", "discovery": discovery}, "secret_ref": "env:OIDC_CLIENT_SECRET"}, headers=admin_headers)
    assert r.status_code == 201, r.text
    oidc_id = r.json()["id"]
    r = await client.get(f"/api/v1/integrations/sso/oidc/start?connection_id={oidc_id}")
    assert r.status_code == 200, r.text
    url = r.json()["authorization_url"]
    assert url.startswith("https://idp.example/auth?") and "client_id=proctoring" in url and f"state={r.json()['state']}" in url and "code_challenge=" in url and "sso%2Foidc%2Fcallback" in url
    r = await client.get(f"/api/v1/integrations/sso/oidc/start?connection_id={oidc_id}&redirect=true", follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"].startswith("https://idp.example/auth")
    # callback с неизвестным state → redirect на фронтенд с ошибкой
    r = await client.get("/api/v1/integrations/sso/oidc/callback?code=x&state=unknown", follow_redirects=False)
    assert r.status_code == 302 and "/auth/sso/callback?error=sso_state_invalid" in r.headers["location"]
    assert (await client.post("/api/v1/integrations/sso/exchange", json={"code": "not-a-valid-code"})).status_code == 401

    # LTI: jwks без ключа — пустой список; login init требует зарегистрированный iss
    r = await client.post("/api/v1/integrations/connections", json={"provider": "moodle_lti", "name": "Moodle", "config": {"issuer": "https://moodle.example", "client_id": "tool-1", "auth_login_url": "https://moodle.example/mod/lti/auth.php", "jwks_url": "https://moodle.example/mod/lti/certs.php", "launch_url": "http://testserver/lti/launch", "deployment_ids": ["1"]}}, headers=admin_headers)
    assert r.status_code == 201, r.text
    r = await client.get("/api/v1/integrations/lti/jwks")
    assert r.status_code == 200 and r.json() == {"keys": []}
    r = await client.get("/api/v1/integrations/lti/login?iss=https://moodle.example&login_hint=42&target_link_uri=http://testserver/lti/launch", follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"].startswith("https://moodle.example/mod/lti/auth.php?") and "login_hint=42" in r.headers["location"]
    assert (await client.get("/api/v1/integrations/lti/login?iss=https://other.example&login_hint=1")).status_code == 404
    r = await client.post("/api/v1/integrations/lti/launch", data={"id_token": "bad", "state": "unknown"}, follow_redirects=False)
    assert r.status_code == 302 and "error=" in r.headers["location"]

    # SAML: metadata → 501, если не установлен python3-saml, иначе 200/422
    r = await client.post("/api/v1/integrations/connections", json={"provider": "saml", "name": "SAML", "config": {"sp": {"entity_id": "https://proctoring.example/sp", "acs_url": "https://proctoring.example/api/v1/integrations/sso/saml/acs"}, "idp": {"entity_id": "https://idp.example/saml", "sso_url": "https://idp.example/saml/sso"}}}, headers=admin_headers)
    assert r.status_code == 201
    r = await client.get("/api/v1/integrations/sso/saml/metadata")
    assert r.status_code in (200, 422, 501)
    if r.status_code == 501:
        assert r.json()["error"]["code"] == "adapter_unavailable"
