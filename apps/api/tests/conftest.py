"""Тестовое окружение: SQLite in-memory, без Redis; bootstrap ролей/организации/demo-данных."""

from __future__ import annotations

import os

os.environ.setdefault("APP_ENV", "test")
os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///:memory:"
os.environ["REDIS_URL"] = ""
os.environ["METRICS_ENABLED"] = "true"
os.environ["MFA_REQUIRED_FOR_ADMIN"] = "true"
os.environ["SEED_DEMO_DATA"] = "true"
os.environ["BOOTSTRAP_ADMIN_EMAIL"] = "admin@example.edu"
os.environ["BOOTSTRAP_ADMIN_PASSWORD"] = "Admin-Pass-123!"
os.environ["JWT_SECRET"] = "test-secret-test-secret-test-secret-123456"

import asyncio  # noqa: E402
from collections.abc import AsyncIterator  # noqa: E402

import pytest  # noqa: E402
import pytest_asyncio  # noqa: E402
from httpx import ASGITransport, AsyncClient  # noqa: E402

from app.bootstrap import DEMO_PASSWORD, run_bootstrap  # noqa: E402
from app.core.db import Base, make_engine, set_engine  # noqa: E402
from app.main import app  # noqa: E402


@pytest.fixture(scope="session")
def event_loop():
    loop = asyncio.new_event_loop()
    yield loop
    loop.close()


@pytest_asyncio.fixture(scope="session")
async def _db_ready():
    engine = make_engine("sqlite+aiosqlite:///:memory:")
    set_engine(engine)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    await run_bootstrap(demo=True)
    yield engine
    await engine.dispose()


@pytest_asyncio.fixture
async def client(_db_ready) -> AsyncIterator[AsyncClient]:
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as c:
        yield c


async def _login(client: AsyncClient, email: str, password: str) -> dict:
    r = await client.post("/api/v1/auth/login", json={"email": email, "password": password})
    assert r.status_code == 200, r.text
    return r.json()


def _auth(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest_asyncio.fixture
async def admin_headers(client: AsyncClient) -> dict[str, str]:
    """Администратор с пройденным MFA (для административных операций)."""
    import pyotp

    tokens = await _login(client, "admin@example.edu", "Admin-Pass-123!")
    if tokens.get("mfa_required"):
        # MFA уже включён в предыдущих тестах — используем секрет из БД
        from sqlalchemy import select

        from app.core.db import get_session_factory
        from app.models import User

        async with get_session_factory()() as db:
            u = (await db.execute(select(User).where(User.email == "admin@example.edu"))).scalar_one()
            code = pyotp.TOTP(u.mfa_secret).now()
        r = await client.post("/api/v1/auth/mfa/verify", json={"mfa_token": tokens["mfa_token"], "code": code})
        assert r.status_code == 200, r.text
        return _auth(r.json()["access_token"])
    headers = _auth(tokens["access_token"])
    setup = await client.post("/api/v1/auth/mfa/setup", headers=headers)
    assert setup.status_code == 200, setup.text
    code = pyotp.TOTP(setup.json()["secret"]).now()
    en = await client.post("/api/v1/auth/mfa/enable", json={"code": code}, headers=headers)
    assert en.status_code == 200, en.text
    tokens = await _login(client, "admin@example.edu", "Admin-Pass-123!")
    assert tokens["mfa_required"]
    code = pyotp.TOTP(setup.json()["secret"]).now()
    r = await client.post("/api/v1/auth/mfa/verify", json={"mfa_token": tokens["mfa_token"], "code": code})
    assert r.status_code == 200, r.text
    return _auth(r.json()["access_token"])


@pytest_asyncio.fixture
async def teacher_headers(client: AsyncClient) -> dict[str, str]:
    return _auth((await _login(client, "teacher@example.edu", DEMO_PASSWORD))["access_token"])


@pytest_asyncio.fixture
async def proctor_headers(client: AsyncClient) -> dict[str, str]:
    return _auth((await _login(client, "proctor@example.edu", DEMO_PASSWORD))["access_token"])


@pytest_asyncio.fixture
async def committee_headers(client: AsyncClient) -> dict[str, str]:
    return _auth((await _login(client, "committee@example.edu", DEMO_PASSWORD))["access_token"])


@pytest_asyncio.fixture
async def student_headers(client: AsyncClient) -> dict[str, str]:
    return _auth((await _login(client, "student@example.edu", DEMO_PASSWORD))["access_token"])


@pytest_asyncio.fixture
async def student2_headers(client: AsyncClient) -> dict[str, str]:
    return _auth((await _login(client, "student2@example.edu", DEMO_PASSWORD))["access_token"])


@pytest.fixture
def login():
    return _login


@pytest.fixture
def auth_header():
    return _auth


async def _start_exam_session(client: AsyncClient, student_headers: dict, teacher_headers: dict, *, student_email: str, title: str, **exam_kwargs) -> dict:
    """Экзамен из одного true/false вопроса, назначенный студенту, и запущенная сессия (IN_PROGRESS)."""
    from sqlalchemy import select

    from app.core.db import get_session_factory
    from app.models import User

    r = await client.post("/api/v1/questions/banks", json={"title": f"Bank {title}"}, headers=teacher_headers)
    bank_id = r.json()["id"]
    r = await client.post(f"/api/v1/questions/banks/{bank_id}/questions", json={"question_type": "true_false", "text": "2+2=4", "options": [{"text": "Верно", "is_correct": True}, {"text": "Неверно"}]}, headers=teacher_headers)
    qid = r.json()["id"]
    r = await client.post("/api/v1/exams", json={"title": title, "duration_minutes": 30, "require_identity": False, **exam_kwargs}, headers=teacher_headers)
    assert r.status_code == 201, r.text
    exam_id = r.json()["id"]
    await client.post(f"/api/v1/exams/{exam_id}/sections", json={"title": "S", "questions": [{"question_id": qid}]}, headers=teacher_headers)
    r = await client.post(f"/api/v1/exams/{exam_id}/publish", headers=teacher_headers)
    assert r.status_code == 200, r.text
    async with get_session_factory()() as db:
        st = (await db.execute(select(User).where(User.email == student_email))).scalar_one()
    await client.post(f"/api/v1/exams/{exam_id}/assignments", json={"user_ids": [st.id]}, headers=teacher_headers)
    r = await client.post("/api/v1/sessions", json={"exam_id": exam_id}, headers=student_headers)
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    await client.post(f"/api/v1/sessions/{sid}/system-check", json={"passed": True}, headers=student_headers)
    await client.post(f"/api/v1/sessions/{sid}/consent", json={"notice_version": "2026-09"}, headers=student_headers)
    r = await client.post(f"/api/v1/sessions/{sid}/start", headers=student_headers)
    assert r.json()["status"] == "IN_PROGRESS", r.text
    return {"exam_id": exam_id, "session_id": sid, "question_id": qid, "session": r.json(), "student_id": st.id}


@pytest.fixture
def start_exam_session():
    return _start_exam_session


@pytest.fixture
def make_event():
    """Фабрика клиентского события: сдвиги start/end в секундах от текущего момента."""
    import uuid
    from datetime import timedelta

    from app.core.time import utcnow

    def _make(event_type: str, start: float, end: float | None = None, *, seq: int = 0, source: str = "client_ai", payload: dict | None = None, **extra) -> dict:
        now = utcnow()
        return {
            "client_event_id": uuid.uuid4().hex, "seq": seq, "event_type": event_type, "source": source, "model_version": "test-1.0", "confidence": 0.9, "quality_score": 0.9,
            "started_at": (now + timedelta(seconds=start)).isoformat(), "ended_at": (now + timedelta(seconds=end)).isoformat() if end is not None else None, "payload": payload or {}, **extra,
        }

    return _make
