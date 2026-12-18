import re

from app import email_mfa
from app.config import get_settings
from tests.conftest import bearer, login
from tests.helpers_accounts import mfa_enforced  # noqa: F401

BASE = "/api/v1/auth/"


def test_email_challenge_rejects_invalid_token(client, monkeypatch):
    def unexpected_delivery(*args, **kwargs):
        raise AssertionError("Invalid MFA token must not trigger delivery")

    monkeypatch.setattr(email_mfa, "deliver", unexpected_delivery)
    payload = {"email": "admin@example.edu"}
    assert client.post(BASE + "mfa/email", json=payload).status_code == 422
    payload["mfa_token"] = "invalid-challenge-token"
    assert client.post(BASE + "mfa/email", json=payload).status_code == 401


def test_email_login(client, monkeypatch, mfa_enforced):  # noqa: F811
    cfg = get_settings()
    monkeypatch.setattr(cfg, "admin_smtp_host", "smtp.example.edu")
    monkeypatch.setattr(cfg, "admin_smtp_from", "service@example.edu")
    out = []

    class Store:
        value = None

        async def eval(self, script, n, key, digest, ttl):
            assert 0 < ttl <= 300
            if "~=" in script:
                if self.value != digest:
                    return 0
                self.value = "used"
            else:
                self.value = digest
            return 1

    store = Store()
    monkeypatch.setattr(email_mfa, "get_redis", lambda: store)
    monkeypatch.setattr(email_mfa, "deliver", lambda address, code: out.append((address, code)))
    address = "admin@example.edu"
    challenge = login(client, address)
    assert challenge["email_challenge"] and "access_token" not in challenge
    assert not client.cookies.get("proctoring_refresh")
    token = {"mfa_token": challenge["mfa_token"]}

    def send(address):
        return client.post(BASE + "mfa/email", json={**token, "email": address})

    def verify(code):
        return client.post(BASE + "mfa/verify", json={**token, "code": code})

    assert send("different@example.edu").status_code == 422
    assert not out
    assert send(address.upper()).json() == {"sent": True}
    assert send(address).status_code == 429
    [(recipient, code)] = out
    assert recipient == address and re.fullmatch("[0-9]{6}", code)
    assert verify("111111" if code != "111111" else "222222").status_code == 401
    tokens = verify(code).json()
    assert tokens["setup_required"] is None
    assert verify(code).status_code == 401

    def allowed(data):
        return client.get("/api/v1/organization-settings", headers=bearer(data)).status_code == 200

    assert allowed(tokens)
    rotated = client.post(
        BASE + "refresh", json={"refresh_token": client.cookies["proctoring_refresh"]}
    )
    assert rotated.json()["setup_required"] is None and allowed(rotated.json())
    assert login(client, address)["email_challenge"]
    assert "access_token" in login(client, "teacher-a@example.edu")
