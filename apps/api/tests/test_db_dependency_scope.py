"""Сессия БД фиксируется до отправки ответа (ТЗ §11: ответы не теряются, клиент видит свою запись).

Yield-зависимость FastAPI с областью по умолчанию закрывается после отправки ответа: commit шёл после 200.
Под нагрузкой согласие (200) ещё не было зафиксировано, когда клиент уже вызывал start (consent_required),
а при ошибке commit клиент получал 200 за несохранённые данные.
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.bootstrap import DEMO_PASSWORD
from app.main import app

APP_DIR = Path(__file__).resolve().parents[1] / "app"


def test_every_get_db_dependency_commits_before_response() -> None:
    # по исходникам: смешение областей в одном запросе дало бы две разные сессии БД
    uses = [(p.relative_to(APP_DIR), m.group(0)) for p in APP_DIR.rglob("*.py") for m in re.finditer(r"Depends\(\s*get_db\b[^)]*\)", p.read_text(encoding="utf-8"))]
    assert uses, "подключения get_db не найдены"
    wrong = sorted({str(p) for p, text in uses if 'scope="function"' not in text})
    assert not wrong, f'get_db подключён без scope="function": {wrong}'


@pytest.mark.asyncio
async def test_commit_failure_is_not_reported_as_success(_db_ready, monkeypatch: pytest.MonkeyPatch) -> None:
    async with AsyncClient(transport=ASGITransport(app=app, raise_app_exceptions=False), base_url="http://testserver") as c:
        r = await c.post("/api/v1/auth/login", json={"email": "student@example.edu", "password": DEMO_PASSWORD})
        token = r.json()["access_token"]

        async def broken_commit(self: AsyncSession) -> None:
            raise RuntimeError("commit failed")

        monkeypatch.setattr(AsyncSession, "commit", broken_commit)
        r = await c.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert r.status_code == 500
