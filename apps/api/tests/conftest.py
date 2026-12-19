"""Общая инфраструктура тестов API.

По умолчанию схема создаётся ``Base.metadata.create_all`` в SQLite в памяти. Если задан
``TEST_DATABASE_URL`` (например ``mysql+asyncmy://root:pw@127.0.0.1:3399/proctoring_test``),
каждый тест получает свежую базу MySQL (DROP/CREATE DATABASE), схема создаётся
``alembic upgrade head`` через ``MIGRATION_DATABASE_URL`` (синхронный pymysql URL), после
чего засеиваются те же фикстуры. Усечение таблиц не подходит: триггеры MySQL запрещают
UPDATE/DELETE в audit_logs, answer_revisions и incident_reviews.
"""

import os

# --- Герметичность: выполняется до любого импорта ``app`` ---------------------------------
# app.db создаёт глобальный engine из DATABASE_URL при импорте, Redis-клиент берёт
# REDIS_URL. Тесты не должны молча ходить в чужую/боевую базу или Redis (на стенде
# localhost:3306 занят MySQL другого проекта), поэтому оба адреса указывают на закрытый
# порт, а глобальный engine дополнительно заблокирован ниже (_block_default_engine).
TEST_DATABASE_URL = os.environ.get("TEST_DATABASE_URL", "").strip() or None
os.environ["DATABASE_URL"] = "mysql+asyncmy://unused:unused@127.0.0.1:1/default_engine_unused"
os.environ["REDIS_URL"] = "redis://127.0.0.1:1/0"
os.environ.pop("MIGRATION_DATABASE_URL", None)
# Фикстуры создают ADMINISTRATOR и EXAM_COMMITTEE без MFA; в production они получили бы 403
# MFA_ENROLLMENT_REQUIRED вне /auth и /account. Тесты учётных записей включают требование
# явно (фикстура ``mfa_enforced`` в tests/helpers_accounts.py).
os.environ["MFA_REQUIRED_ROLES"] = ""
# То же для эталона лица: фикстурные студенты его не снимали; тесты эталона включают
# требование явно (фикстура ``face_enforced`` в tests/test_face_reference.py).
os.environ["FACE_ENROLLMENT_REQUIRED_ROLES"] = ""

import asyncio  # noqa: E402
import re  # noqa: E402
import zlib  # noqa: E402
from collections.abc import Iterator  # noqa: E402
from io import BytesIO  # noqa: E402
from pathlib import Path  # noqa: E402
from typing import BinaryIO  # noqa: E402

import pytest  # noqa: E402
import sqlalchemy as sa  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import event, select  # noqa: E402
from sqlalchemy.ext.asyncio import (  # noqa: E402
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import NullPool, StaticPool  # noqa: E402

# Test configuration must not inherit the server's .env, cookies, model URLs or secrets.
from app.config import Settings  # noqa: E402

Settings.model_config = {**Settings.model_config, "env_file": None}
_ISOLATED_SETTINGS = {
    "DATABASE_URL",
    "REDIS_URL",
    "MFA_REQUIRED_ROLES",
    "FACE_ENROLLMENT_REQUIRED_ROLES",
}
for _setting in Settings.model_fields:
    if _setting.upper() not in _ISOLATED_SETTINGS:
        os.environ.pop(_setting.upper(), None)

import app.db as app_db  # noqa: E402
from app.bootstrap import PERMISSIONS, ROLE_PERMISSIONS  # noqa: E402
from app.broker import MemoryBroker, set_broker  # noqa: E402
from app.config import get_settings  # noqa: E402
from app.db import get_db, set_session_factory  # noqa: E402
from app.evidence_storage import get_evidence_storage  # noqa: E402
from app.face_engine import (  # noqa: E402
    EMBEDDING_SIZE,
    MULTIPLE_FACES,
    NO_FACE,
    FaceAnalysis,
    get_face_engine,
)
from app.main import app  # noqa: E402
from app.models import Base, Organization, Permission, Role, User  # noqa: E402
from app.rate_limit import MemoryRateLimiter, get_rate_limiter  # noqa: E402
from app.security import hash_password  # noqa: E402
from app.token_denylist import reset_local_denylist  # noqa: E402

PASSWORD = "correct-horse-battery"  # noqa: S105 - test fixture
API_ROOT = Path(__file__).resolve().parents[1]
IS_MYSQL = bool(TEST_DATABASE_URL) and sa.make_url(TEST_DATABASE_URL).get_backend_name() == "mysql"
if TEST_DATABASE_URL and not IS_MYSQL:
    raise pytest.UsageError("TEST_DATABASE_URL supports only MySQL (mysql+asyncmy://...)")


@event.listens_for(app_db.engine.sync_engine, "do_connect")
def _block_default_engine(dialect, connection_record, cargs, cparams):  # noqa: ANN001, ARG001
    """Любое обращение к глобальному engine (DATABASE_URL) в тестах — ошибка.

    /ready намеренно использует его и ожидает 503: исключение перехватывается пробой.
    """
    raise RuntimeError(
        "app.db.engine (DATABASE_URL) must not be used in tests; use session_factory"
    )


class FakeStorage:
    """Хранилище объектов в памяти: put/remove/stat/open без MinIO."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.removed: list[str] = []

    def put(self, object_key: str, stream: BinaryIO, size: int, content_type: str) -> None:
        self.objects[object_key] = stream.read(size)

    def remove(self, object_key: str) -> None:
        self.removed.append(object_key)
        self.objects.pop(object_key, None)

    def stat(self, object_key: str) -> int:
        from app.evidence_storage import ObjectNotFoundError

        if object_key not in self.objects:
            raise ObjectNotFoundError(object_key)
        return len(self.objects[object_key])

    def open(self, object_key: str, offset: int = 0, length: int | None = None):  # noqa: ANN201
        data = self.objects[object_key]
        end = len(data) if length is None else offset + length
        yield data[offset:end]


class FakeFaceEngine:
    """Распознавание лиц без моделей: лицо «человека» задаётся маркером ``PERSON:<имя>``
    в байтах снимка, ``MULTI`` — несколько лиц, без маркера — лица нет."""

    model_version = "fake-face-v1"

    def __init__(self) -> None:
        self.calls = 0

    def analyze(self, image: bytes) -> FaceAnalysis:
        self.calls += 1
        if b"MULTI" in image:
            return FaceAnalysis(faces=2, score=0.9, problem=MULTIPLE_FACES)
        marker = re.search(rb"PERSON:(\w+)", image)
        if marker is None:
            return FaceAnalysis(faces=0, problem=NO_FACE)
        vector = [0.0] * EMBEDDING_SIZE
        vector[zlib.crc32(marker.group(1)) % EMBEDDING_SIZE] = 1.0
        return FaceAnalysis(faces=1, embedding=tuple(vector), score=0.95)


USERS = {
    # id, email, roles
    "admin-a": ("admin@example.edu", ["ADMINISTRATOR"]),
    "teacher-a": ("teacher-a@example.edu", ["TEACHER"]),
    "teacher-a2": ("teacher-a2@example.edu", ["TEACHER"]),
    "proctor-a": ("proctor-a@example.edu", ["PROCTOR"]),
    "committee-a": ("committee-a@example.edu", ["EXAM_COMMITTEE"]),
    "student-a": ("student-a@example.edu", ["STUDENT"]),
    "student-a2": ("student-a2@example.edu", ["STUDENT"]),
}


# --- MySQL: свежая база на тест + alembic upgrade head --------------------------------------


def mysql_url(database: str | None = None, *, sync: bool) -> sa.URL:
    """URL тестового сервера MySQL; ``database`` заменяет имя базы из TEST_DATABASE_URL."""
    if not TEST_DATABASE_URL:
        raise RuntimeError("TEST_DATABASE_URL is not set")
    url = sa.make_url(TEST_DATABASE_URL)
    if database is not None:
        url = url.set(database=database)
    return url.set(drivername="mysql+pymysql") if sync else url


def recreate_mysql_database(database: str) -> None:
    """DROP/CREATE DATABASE. Имя обязано содержать ``test`` — защита от чужой базы."""
    if "test" not in database.lower():
        raise RuntimeError(f"Refusing to drop database {database!r}: name must contain 'test'")
    # URL.set() пропускает None, поэтому базу убираем через _replace.
    server = sa.create_engine(mysql_url(sync=True)._replace(database=None), poolclass=NullPool)
    try:
        with server.connect() as connection:
            connection.exec_driver_sql(f"DROP DATABASE IF EXISTS `{database}`")
            connection.exec_driver_sql(
                f"CREATE DATABASE `{database}` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
            )
    finally:
        server.dispose()


def app_engine_isolation_level() -> str | None:
    """isolation_level боевого engine из app.db (None — умолчание сервера, в MySQL RR).

    SQLAlchemy 2.1 хранит create_engine(isolation_level=...) в приватном атрибуте
    диалекта, .execution_options(isolation_level=...) — в опциях engine.
    """
    sync_engine = app_db.engine.sync_engine
    dialect = sync_engine.dialect
    return (
        sync_engine.get_execution_options().get("isolation_level")
        or getattr(dialect, "_on_connect_isolation_level", None)
        or getattr(dialect, "isolation_level", None)
    )


def alembic_config():  # noqa: ANN201
    from alembic.config import Config

    # Без ini-файла: env.py иначе вызывает logging.fileConfig, который отключает уже
    # созданные логгеры приложения на весь прогон.
    config = Config()
    config.set_main_option("script_location", str(API_ROOT / "migrations"))
    return config


def run_alembic(database: str, action: str, *arguments: str) -> None:
    """``alembic <action> <arguments>`` для базы тестового сервера через MIGRATION_DATABASE_URL.

    env.py читает адрес из настроек, поэтому переменная ставится на время вызова.
    """
    from alembic import command

    previous = os.environ.get("MIGRATION_DATABASE_URL")
    os.environ["MIGRATION_DATABASE_URL"] = mysql_url(database, sync=True).render_as_string(
        hide_password=False
    )
    get_settings.cache_clear()
    try:
        getattr(command, action)(alembic_config(), *arguments)
    finally:
        if previous is None:
            os.environ.pop("MIGRATION_DATABASE_URL", None)
        else:
            os.environ["MIGRATION_DATABASE_URL"] = previous
        get_settings.cache_clear()


# --- Фикстуры данных ---------------------------------------------------------------------------


async def seed_fixtures(factory: async_sessionmaker[AsyncSession]) -> None:
    """Организации, роли и пользователи. Разрешения — get-or-create: на MySQL миграции
    0009/0010/0012 уже вставили часть кодов, а выдать их ролям не смогли (ролей ещё нет)."""
    async with factory() as db:
        existing = {item.code: item for item in await db.scalars(select(Permission))}
        permissions = {
            code: existing.get(code) or Permission(code=code, description=description)
            for code, description in PERMISSIONS.items()
        }
        organization = Organization(id="org-a", name="University A", slug="university-a")
        other_organization = Organization(id="org-b", name="University B", slug="university-b")
        roles = {
            code: Role(
                id=f"role-{code.lower()}-a",
                organization_id="org-a",
                code=code,
                name=code.title(),
                permissions=[permissions[item] for item in sorted(permission_codes)],
            )
            for code, permission_codes in ROLE_PERMISSIONS.items()
        }
        other_student_role = Role(
            id="role-student-b",
            organization_id="org-b",
            code="STUDENT",
            name="Student",
            permissions=[permissions["exams.read"], permissions["sessions.self"]],
        )
        users = [
            User(
                id=user_id,
                organization_id="org-a",
                email=email,
                full_name=user_id.replace("-", " ").title(),
                password_hash=hash_password(PASSWORD),
                roles=[roles[code] for code in role_codes],
            )
            for user_id, (email, role_codes) in USERS.items()
        ]
        other_user = User(
            id="student-b",
            organization_id="org-b",
            email="student@example.edu",
            full_name="Other Student",
            password_hash=hash_password(PASSWORD),
            roles=[other_student_role],
        )
        # Организации — отдельным flush: на MySQL внешние ключи проверяются сразу.
        db.add_all([organization, other_organization])
        await db.flush()
        db.add_all([*roles.values(), other_student_role, *users, other_user])
        await db.commit()


@pytest.fixture
def session_factory() -> Iterator[async_sessionmaker[AsyncSession]]:
    if IS_MYSQL:
        database = mysql_url(sync=False).database or "proctoring_test"
        recreate_mysql_database(database)
        run_alembic(database, "upgrade", "head")
        # NullPool: соединения asyncmy привязаны к event loop, а тесты ходят в базу и из
        # цикла TestClient, и из asyncio.run(); пул переиспользовал бы чужие соединения.
        # Уровень изоляции повторяет боевой engine (app.db), чтобы тесты блокировок
        # проверяли ту же конфигурацию.
        isolation = app_engine_isolation_level()
        engine = create_async_engine(
            mysql_url(database, sync=False),
            poolclass=NullPool,
            **({"isolation_level": isolation} if isolation else {}),
        )
    else:
        engine = create_async_engine(
            "sqlite+aiosqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
    factory = async_sessionmaker(engine, expire_on_commit=False)

    async def prepare() -> None:
        if not IS_MYSQL:
            async with engine.begin() as connection:
                await connection.run_sync(Base.metadata.create_all)
        await seed_fixtures(factory)

    asyncio.run(prepare())
    yield factory
    asyncio.run(engine.dispose())


@pytest.fixture
def rate_limiter() -> MemoryRateLimiter:
    return MemoryRateLimiter()


@pytest.fixture
def storage() -> FakeStorage:
    return FakeStorage()


@pytest.fixture
def face_engine() -> FakeFaceEngine:
    return FakeFaceEngine()


@pytest.fixture
def broker() -> Iterator[MemoryBroker]:
    memory_broker = MemoryBroker()
    set_broker(memory_broker)
    yield memory_broker
    set_broker(None)


@pytest.fixture
def client(
    session_factory: async_sessionmaker[AsyncSession],
    rate_limiter: MemoryRateLimiter,
    storage: FakeStorage,
    broker: MemoryBroker,
    face_engine: FakeFaceEngine,
) -> Iterator[TestClient]:
    async def override_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_db
    app.dependency_overrides[get_rate_limiter] = lambda: rate_limiter
    app.dependency_overrides[get_evidence_storage] = lambda: storage
    app.dependency_overrides[get_face_engine] = lambda: face_engine
    set_session_factory(session_factory)
    reset_local_denylist()
    try:
        with TestClient(app) as test_client:
            yield test_client
    finally:
        set_session_factory(None)
        app.dependency_overrides.clear()


def login(client: TestClient, email: str, organization: str = "university-a") -> dict[str, str]:
    response = client.post(
        "/api/v1/auth/login",
        json={"organization_slug": organization, "email": email, "password": PASSWORD},
    )
    assert response.status_code == 200, response.text
    return response.json()


def bearer(tokens: dict[str, str]) -> dict[str, str]:
    return {"Authorization": f"Bearer {tokens['access_token']}"}


@pytest.fixture
def admin_tokens(client: TestClient) -> dict[str, str]:
    return login(client, "admin@example.edu")


@pytest.fixture
def student_tokens(client: TestClient) -> dict[str, str]:
    return login(client, "student-a@example.edu")


@pytest.fixture
def teacher_tokens(client: TestClient) -> dict[str, str]:
    return login(client, "teacher-a@example.edu")


@pytest.fixture
def other_teacher_tokens(client: TestClient) -> dict[str, str]:
    return login(client, "teacher-a2@example.edu")


@pytest.fixture
def proctor_tokens(client: TestClient) -> dict[str, str]:
    return login(client, "proctor-a@example.edu")


@pytest.fixture
def study(monkeypatch, client, teacher_tokens, other_teacher_tokens, admin_tokens):
    """A client of the study API with the pilot enabled (tests/helpers_study.py)."""
    from tests.helpers_study import build_study

    return build_study(monkeypatch, teacher_tokens, other_teacher_tokens, admin_tokens)


@pytest.fixture
def local_pilot(client, admin_tokens, student_tokens, monkeypatch, session_factory):
    """A LOCAL_ONLY organization with two students (tests/helpers_local.py)."""
    from tests.helpers_local import local_organization

    return local_organization(client, admin_tokens, student_tokens, monkeypatch, session_factory)


__all__ = ["IS_MYSQL", "BytesIO", "FakeStorage", "bearer", "login"]
