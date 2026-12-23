"""HYB-12: a group that signs in at once must not exhaust the memory of the API.

One Argon2id check holds 64 MB. In the shared pool of 40 threads they needed 2.5 GB, and the kernel
stopped the API of the load stand in the first two seconds."""

import asyncio
import threading
import time

from app import ad_auth, security
from app.config import get_settings
from app.db import get_db
from app.main import app
from tests.conftest import PASSWORD, bearer
from tests.helpers_accounts import STRONG_PASSWORD
from tests.test_ad_login import ad_enabled  # noqa: F401 - фикстура


def test_password_checks_wait_for_each_other(monkeypatch):
    lock, running, peak = threading.Lock(), 0, 0

    def check(_password, _encoded):
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
        time.sleep(0.01)
        with lock:
            running -= 1
        return True

    monkeypatch.setattr(security, "verify_password_constant_time", check)

    async def group():
        calls = (security.verify_password_async("any", None) for _ in range(40))
        return await asyncio.gather(*calls)

    assert asyncio.run(group()) == [True] * 40
    assert peak == get_settings().password_hash_concurrency


def test_waiting_for_a_password_check_holds_no_database_connection(
    client,
    student_tokens,
    ad_enabled,  # noqa: F811
    session_factory,
    monkeypatch,
):
    """500 входов сразу занимали весь пул БД, и запросы идущего экзамена ждали или падали."""
    sessions, held = [], []

    async def tracked():
        async with session_factory() as db:
            sessions.append(db)
            yield db

    app.dependency_overrides[get_db] = tracked

    def watched(name, call):
        def wrapper(*args, **kwargs):
            held.append((name, sessions[-1].in_transaction()))
            return call(*args, **kwargs)

        return wrapper

    for module, name in (
        (security, "verify_password_constant_time"),
        (security, "hash_password"),
        (ad_auth, "authenticate"),
    ):
        monkeypatch.setattr(module, name, watched(name, getattr(module, name)))

    def sign_in(email, password):
        body = {"organization_slug": "university-a", "email": email, "password": password}
        return client.post("/api/v1/auth/login", json=body)

    assert sign_in("student-a@example.edu", PASSWORD).status_code == 200
    assert held == [("verify_password_constant_time", False)]

    # Первый вход через AD: проверка, каталог и хеш новой учётной записи.
    held.clear()
    assert sign_in("ivanov", "s-pass").status_code == 200
    assert {name for name, _ in held} == {
        "verify_password_constant_time",
        "authenticate",
        "hash_password",
    }
    assert not any(busy for _, busy in held), held

    # Смена пароля: группа с временными паролями меняет их одновременно.
    held.clear()
    changed = client.post(
        "/api/v1/account/password",
        headers=bearer(student_tokens),
        json={"current_password": PASSWORD, "new_password": STRONG_PASSWORD},
    )
    assert changed.status_code == 200, changed.text
    assert len(held) == 3 and not any(busy for _, busy in held), held
