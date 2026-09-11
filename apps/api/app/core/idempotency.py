"""Идемпотентность критических операций (ТЗ §17): ключ → сохранённый ответ."""

from __future__ import annotations

import json
from typing import Any

from .redis import get_redis

_local: dict[str, str] = {}
TTL = 24 * 3600


async def get_cached(scope: str, key: str) -> Any | None:
    rk = f"idem:{scope}:{key}"
    r = get_redis()
    raw: str | None = None
    if r is not None:
        try:
            raw = await r.get(rk)
        except Exception:  # noqa: BLE001
            raw = _local.get(rk)
    else:
        raw = _local.get(rk)
    return json.loads(raw) if raw else None


async def store(scope: str, key: str, value: Any) -> None:
    rk = f"idem:{scope}:{key}"
    raw = json.dumps(value, ensure_ascii=False, default=str)
    r = get_redis()
    if r is not None:
        try:
            await r.set(rk, raw, ex=TTL)
            return
        except Exception:  # noqa: BLE001
            pass
    _local[rk] = raw
    if len(_local) > 20000:
        _local.clear()
