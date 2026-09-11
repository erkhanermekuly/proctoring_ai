"""Rate limiting для auth, upload, event ingestion, admin API (ТЗ §22).

Redis fixed-window счётчик; при недоступности Redis — in-memory fallback (одна реплика).
"""

from __future__ import annotations

import time
from collections import defaultdict

from .config import settings
from .errors import RateLimited
from .redis import get_redis

_local: dict[str, tuple[int, float]] = defaultdict(lambda: (0, 0.0))


def parse_rule(rule: str) -> tuple[int, int]:
    n, w = rule.split("/")
    return int(n), int(w)


async def check_rate_limit(bucket: str, key: str, rule: str | None = None) -> None:
    if settings.is_test and not getattr(settings, "rate_limit_in_tests", False):
        return
    limit, window = parse_rule(rule or getattr(settings, f"rate_limit_{bucket}", settings.rate_limit_default))
    now = time.time()
    slot = int(now // window)
    rkey = f"rl:{bucket}:{key}:{slot}"
    r = get_redis()
    count: int
    if r is not None:
        try:
            pipe = r.pipeline()
            pipe.incr(rkey)
            pipe.expire(rkey, window + 1)
            res = await pipe.execute()
            count = int(res[0])
        except Exception:  # noqa: BLE001
            count = _local_incr(rkey, window, now)
    else:
        count = _local_incr(rkey, window, now)
    if count > limit:
        raise RateLimited("Слишком много запросов, повторите позже", details={"bucket": bucket, "limit": limit, "window": window})


def _local_incr(rkey: str, window: int, now: float) -> int:
    count, exp = _local[rkey]
    if exp and exp < now:
        count = 0
    count += 1
    _local[rkey] = (count, now + window + 1)
    if len(_local) > 50000:
        for k in [k for k, (_c, e) in _local.items() if e < now]:
            _local.pop(k, None)
    return count
