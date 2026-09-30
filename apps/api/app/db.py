from collections.abc import AsyncIterator

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import get_settings

settings = get_settings()
# READ COMMITTED: в REPEATABLE READ (умолчание MySQL) блокирующие чтения без точного
# индекса ставили gap-блокировки на целые диапазоны — heartbeat и autosave ждали worker'а,
# а «чтение отсутствующей строки → INSERT» давало дедлоки 1213 на старте экзамена.
# hide_parameters: значения параметров SQL (PII, токены) не попадают в тексты ошибок.
engine = create_async_engine(
    settings.database_url,
    pool_pre_ping=True,
    pool_recycle=1800,
    pool_size=settings.db_pool_size,
    max_overflow=settings.db_max_overflow,
    pool_timeout=settings.db_pool_timeout_seconds,
    isolation_level="READ COMMITTED",
    hide_parameters=True,
)
SessionFactory = async_sessionmaker(engine, expire_on_commit=False)

_session_factory_override: async_sessionmaker[AsyncSession] | None = None


def get_session_factory() -> async_sessionmaker[AsyncSession]:
    """Фабрика сессий для кода вне request-цикла (WebSocket, worker); в тестах подменяется."""
    return _session_factory_override or SessionFactory


def set_session_factory(factory: async_sessionmaker[AsyncSession] | None) -> None:
    global _session_factory_override
    _session_factory_override = factory


async def get_db() -> AsyncIterator[AsyncSession]:
    async with get_session_factory()() as session:
        yield session
