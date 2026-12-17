"""MFA (TOTP, RFC 6238): подключение, вход в два шага, повтор кода, коды восстановления,
обязательность для административных ролей (HTTP и WebSocket), сброс администратором."""

import asyncio

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from starlette.websockets import WebSocketDisconnect

from app.mfa import MfaState, match_totp, open_state, seal_state, totp_code
from app.models import User
from tests import helpers_accounts
from tests.conftest import bearer, login
from tests.helpers_accounts import MfaClock, audit_actions, enroll_mfa, post_login

mfa_clock = helpers_accounts.mfa_clock
mfa_enforced = helpers_accounts.mfa_enforced


def test_totp_matches_rfc6238_reference_vector() -> None:
    # RFC 6238, приложение B: секрет "12345678901234567890", T=59 → 94287082 (8 цифр);
    # 6 младших цифр — 287082.
    secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"
    assert totp_code(secret, 59 // 30) == "287082"
    assert match_totp(secret, "287082", last_step=0, timestamp=59) == 1
    # Тот же шаг повторно не принимается, соседние шаги — принимаются (±1).
    assert match_totp(secret, "287082", last_step=1, timestamp=59) is None
    assert match_totp(secret, totp_code(secret, 2), last_step=1, timestamp=59) == 2


def test_state_is_encrypted_and_tamper_evident() -> None:
    sealed = seal_state(MfaState("JBSWY3DPEHPK3PXP", 7))
    assert "JBSWY3DPEHPK3PXP" not in sealed
    assert open_state(sealed) == MfaState("JBSWY3DPEHPK3PXP", 7)
    assert open_state(sealed[:-4] + "AAAA") is None


def test_setup_enable_and_two_step_login(
    client: TestClient, admin_tokens: dict[str, str], mfa_clock: MfaClock
) -> None:
    setup = client.post("/api/v1/account/mfa/setup", headers=bearer(admin_tokens))
    assert setup.status_code == 200
    body = setup.json()
    assert body["otpauth_uri"].startswith("otpauth://totp/")
    assert "secret=" + body["secret"] in body["otpauth_uri"]
    assert (
        body["qr_svg"].startswith("<svg") and 'xmlns="http://www.w3.org/2000/svg"' in body["qr_svg"]
    )
    status = client.get("/api/v1/account/mfa", headers=bearer(admin_tokens)).json()
    assert status["pending_setup"] is True and status["enabled"] is False

    wrong = client.post(
        "/api/v1/account/mfa/enable", headers=bearer(admin_tokens), json={"code": "000000"}
    )
    assert wrong.status_code == 422 and wrong.json()["detail"]["code"] == "MFA_CODE_INVALID"
    enabled = client.post(
        "/api/v1/account/mfa/enable",
        headers=bearer(admin_tokens),
        json={"code": mfa_clock.code(body["secret"])},
    )
    assert enabled.status_code == 200, enabled.text
    codes = enabled.json()["recovery_codes"]
    assert len(codes) == 10 and len(set(codes)) == 10

    # Вход: пароль → только MFA-токен, без токенов доступа и без cookie.
    client.cookies.clear()
    first = post_login(client, "admin@example.edu")
    assert first.status_code == 200
    challenge = first.json()
    assert challenge["mfa_required"] is True
    assert "access_token" not in challenge
    assert not client.cookies.get("proctoring_refresh")
    # Код шага, уже использованного при подключении, повторно не принимается.
    replay = client.post(
        "/api/v1/auth/mfa/verify",
        json={"mfa_token": challenge["mfa_token"], "code": mfa_clock.code(body["secret"])},
    )
    assert replay.status_code == 401 and replay.json()["detail"]["code"] == "MFA_CODE_INVALID"
    mfa_clock.advance()
    code = mfa_clock.code(body["secret"])
    verified = client.post(
        "/api/v1/auth/mfa/verify", json={"mfa_token": challenge["mfa_token"], "code": code}
    )
    assert verified.status_code == 200, verified.text
    tokens = verified.json()
    assert "refresh_token" not in tokens and client.cookies.get("proctoring_refresh")
    me = client.get("/api/v1/auth/me", headers=bearer(tokens)).json()
    assert me["mfa_enabled"] is True
    # MFA-токен одноразовый; тот же код в том же шаге не принимается и с новым токеном.
    again = client.post(
        "/api/v1/auth/mfa/verify", json={"mfa_token": challenge["mfa_token"], "code": code}
    )
    assert again.status_code == 401
    second = post_login(client, "admin@example.edu").json()
    same_step = client.post(
        "/api/v1/auth/mfa/verify", json={"mfa_token": second["mfa_token"], "code": code}
    )
    assert same_step.status_code == 401
    actions = audit_actions(client, tokens)
    assert "account.mfa_enabled" in actions and "auth.mfa_failed" in actions


def test_recovery_code_is_single_use(
    client: TestClient, admin_tokens: dict[str, str], mfa_clock: MfaClock
) -> None:
    _, codes = enroll_mfa(client, admin_tokens, mfa_clock)
    challenge = post_login(client, "admin@example.edu").json()
    used = client.post(
        "/api/v1/auth/mfa/verify",
        json={"mfa_token": challenge["mfa_token"], "code": codes[0].upper().replace("-", " ")},
    )
    assert used.status_code == 200, used.text
    remaining = client.get("/api/v1/account/mfa", headers=bearer(used.json())).json()
    assert remaining["recovery_codes_remaining"] == 9
    challenge = post_login(client, "admin@example.edu").json()
    reused = client.post(
        "/api/v1/auth/mfa/verify", json={"mfa_token": challenge["mfa_token"], "code": codes[0]}
    )
    assert reused.status_code == 401


def test_mfa_token_attempts_are_limited(
    client: TestClient, admin_tokens: dict[str, str], mfa_clock: MfaClock
) -> None:
    secret, _ = enroll_mfa(client, admin_tokens, mfa_clock)
    challenge = post_login(client, "admin@example.edu").json()
    for _ in range(5):
        attempt = client.post(
            "/api/v1/auth/mfa/verify", json={"mfa_token": challenge["mfa_token"], "code": "123456"}
        )
        assert attempt.status_code == 401
    # После 5 неудач токен второго шага сгорает даже с верным кодом.
    burned = client.post(
        "/api/v1/auth/mfa/verify",
        json={"mfa_token": challenge["mfa_token"], "code": mfa_clock.code(secret)},
    )
    assert burned.status_code == 401
    assert burned.json()["detail"]["code"] == "MFA_TOKEN_INVALID"


def test_access_token_cannot_be_used_as_mfa_token(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    response = client.post(
        "/api/v1/auth/mfa/verify",
        json={"mfa_token": admin_tokens["access_token"], "code": "123456"},
    )
    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "MFA_TOKEN_INVALID"


@pytest.mark.usefixtures("mfa_enforced")
def test_admin_without_mfa_is_limited_to_account_endpoints(
    client: TestClient, admin_tokens: dict[str, str], mfa_clock: MfaClock
) -> None:
    assert admin_tokens["setup_required"] == "MFA_ENROLLMENT_REQUIRED"
    blocked = client.get("/api/v1/admin/users", headers=bearer(admin_tokens))
    assert blocked.status_code == 403
    assert blocked.json()["detail"]["code"] == "MFA_ENROLLMENT_REQUIRED"
    me = client.get("/api/v1/auth/me", headers=bearer(admin_tokens))
    assert me.status_code == 200
    assert me.json()["mfa_required"] is True and me.json()["mfa_enabled"] is False
    # Студент под требование не попадает.
    student = login(client, "student-a@example.edu")
    assert client.get("/api/v1/me/assignments", headers=bearer(student)).status_code == 200

    enroll_mfa(client, admin_tokens, mfa_clock)
    assert client.get("/api/v1/admin/users", headers=bearer(admin_tokens)).status_code == 200


@pytest.mark.usefixtures("mfa_enforced")
def test_websocket_refuses_accounts_with_pending_setup(
    client: TestClient, admin_tokens: dict[str, str]
) -> None:
    with client.websocket_connect("/api/v1/ws/sessions/unknown-session") as socket:
        socket.send_json({"type": "auth", "access_token": admin_tokens["access_token"]})
        with pytest.raises(WebSocketDisconnect) as closed:
            socket.receive_json()
    assert closed.value.code == 4401


def test_disable_requires_password_and_code(
    client: TestClient, admin_tokens: dict[str, str], mfa_clock: MfaClock
) -> None:
    secret, codes = enroll_mfa(client, admin_tokens, mfa_clock)
    wrong_password = client.post(
        "/api/v1/account/mfa/disable",
        headers=bearer(admin_tokens),
        json={"password": "not-the-password", "code": mfa_clock.code(secret)},
    )
    assert wrong_password.status_code == 422  # поле, а не потеря сессии
    disabled = client.post(
        "/api/v1/account/mfa/disable",
        headers=bearer(admin_tokens),
        json={"password": "correct-horse-battery", "code": codes[1]},
    )
    assert disabled.status_code == 204, disabled.text
    status = client.get("/api/v1/account/mfa", headers=bearer(admin_tokens)).json()
    assert status["enabled"] is False and status["pending_setup"] is False
    assert "access_token" in post_login(client, "admin@example.edu").json()


def test_admin_mfa_reset_ends_sessions(
    client: TestClient,
    admin_tokens: dict[str, str],
    mfa_clock: MfaClock,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    proctor = login(client, "proctor-a@example.edu")
    enroll_mfa(client, proctor, mfa_clock)
    reset = client.post("/api/v1/admin/users/proctor-a/mfa-reset", headers=bearer(admin_tokens))
    assert reset.status_code == 200, reset.text
    assert reset.json()["mfa_enabled"] is False
    assert client.get("/api/v1/auth/me", headers=bearer(proctor)).status_code == 401
    assert "access_token" in post_login(client, "proctor-a@example.edu").json()

    async def stored() -> User:
        async with session_factory() as db:
            return await db.scalar(select(User).where(User.id == "proctor-a"))

    user = asyncio.run(stored())
    assert user.mfa_secret_encrypted is None and user.mfa_recovery_codes is None
    self_reset = client.post("/api/v1/admin/users/admin-a/mfa-reset", headers=bearer(admin_tokens))
    assert self_reset.status_code == 409


def test_recovery_codes_are_stored_hashed(
    client: TestClient,
    admin_tokens: dict[str, str],
    mfa_clock: MfaClock,
    session_factory: async_sessionmaker[AsyncSession],
) -> None:
    secret, codes = enroll_mfa(client, admin_tokens, mfa_clock)

    async def stored() -> User:
        async with session_factory() as db:
            return await db.scalar(select(User).where(User.id == "admin-a"))

    user = asyncio.run(stored())
    assert secret not in (user.mfa_secret_encrypted or "")
    assert all(code not in str(user.mfa_recovery_codes) for code in codes)
    regenerated = client.post(
        "/api/v1/account/mfa/recovery-codes",
        headers=bearer(admin_tokens),
        json={"code": mfa_clock.code(secret)},
    )
    assert regenerated.status_code == 200
    assert set(regenerated.json()["recovery_codes"]).isdisjoint(codes)
