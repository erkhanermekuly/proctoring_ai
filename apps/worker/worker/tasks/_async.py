"""Запуск async-сервисов API из синхронных Celery-задач."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

from app.core.db import dispose_engine, get_session_factory


def run_with_db(fn: Callable[..., Awaitable[Any]], *args: Any, **kwargs: Any) -> Any:
    async def _inner() -> Any:
        try:
            async with get_session_factory()() as db:
                try:
                    result = await fn(db, *args, **kwargs)
                    await db.commit()
                    return result
                except Exception:
                    await db.rollback()
                    raise
        finally:
            await dispose_engine()

    return asyncio.run(_inner())
