"""Серверный тайм-аут сеанса (ТЗ §22).

Клиентский автовыход закрывает вкладку через 30 минут бездействия, но refresh-токен живёт 7 дней
и сам по себе пустил бы обратно после долгого перерыва. Сервер не продлевает вход, если обновления
токена не было дольше лимита: момент последней активности — created_at действующего токена,
потому что при каждом обновлении он ротируется.
"""

from __future__ import annotations

from datetime import timedelta

from sqlalchemy import select

from app.bootstrap import DEMO_PASSWORD
from app.core.config import settings
from app.core.db import get_session_factory
from app.core.security import hash_token
from app.core.time import utcnow
from app.models.auth import RefreshToken

HEADERS = {"X-Requested-With": "proctoring-web"}


async def _login(client) -> str:
    r = await client.post("/api/v1/auth/login", json={"email": "student@example.edu", "password": DEMO_PASSWORD}, headers=HEADERS)
    assert r.status_code == 200, r.text
    token = r.json()["refresh_token"]
    assert token, "ожидался refresh token в ответе"
    return token


async def _age_token(raw: str, minutes: int) -> None:
    async with get_session_factory()() as db:
        rt = (await db.execute(select(RefreshToken).where(RefreshToken.token_hash == hash_token(raw)))).scalar_one()
        rt.created_at = utcnow() - timedelta(minutes=minutes)
        db.add(rt)
        await db.commit()


async def test_fresh_session_is_refreshed(client) -> None:
    raw = await _login(client)
    r = await client.post("/api/v1/auth/refresh", json={"refresh_token": raw}, headers=HEADERS)
    assert r.status_code == 200, r.text
    assert r.json()["access_token"]


async def test_refresh_rejected_after_idle(client) -> None:
    raw = await _login(client)
    await _age_token(raw, settings.session_idle_minutes + 1)

    r = await client.post("/api/v1/auth/refresh", json={"refresh_token": raw}, headers=HEADERS)
    assert r.status_code == 401, r.text
    assert r.json()["error"]["code"] == "session_idle"


async def test_idle_expiry_revokes_whole_family(client) -> None:
    """Простой закрывает сеанс целиком: повторная попытка тем же токеном тоже отклоняется."""
    raw = await _login(client)
    await _age_token(raw, settings.session_idle_minutes + 5)
    assert (await client.post("/api/v1/auth/refresh", json={"refresh_token": raw}, headers=HEADERS)).status_code == 401

    async with get_session_factory()() as db:
        rt = (await db.execute(select(RefreshToken).where(RefreshToken.token_hash == hash_token(raw)))).scalar_one()
        assert rt.revoked_at is not None, "токен должен быть отозван"
