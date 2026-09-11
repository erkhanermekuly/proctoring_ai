"""Синхронный доступ к БД для Celery-задач (тот же URL, драйвер pymysql/sqlite)."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import settings

_engine = None
_factory = None


def sync_url() -> str:
    return settings.database_url.replace("mysql+aiomysql", "mysql+pymysql").replace("sqlite+aiosqlite", "sqlite")


def get_engine():  # noqa: ANN201
    global _engine, _factory
    if _engine is None:
        url = sync_url()
        kwargs = {"pool_pre_ping": True}
        if not url.startswith("sqlite"):
            kwargs.update(pool_size=5, max_overflow=10, pool_recycle=1800)
        _engine = create_engine(url, **kwargs)
        _factory = sessionmaker(bind=_engine, expire_on_commit=False)
    return _engine


@contextmanager
def session_scope() -> Iterator[Session]:
    get_engine()
    assert _factory is not None
    s = _factory()
    try:
        yield s
        s.commit()
    except Exception:
        s.rollback()
        raise
    finally:
        s.close()
