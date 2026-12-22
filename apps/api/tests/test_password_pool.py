"""HYB-12: a group that signs in at once must not exhaust the memory of the API.

One Argon2id check holds 64 MB. In the shared pool of 40 threads they needed 2.5 GB, and the kernel
stopped the API of the load stand in the first two seconds."""

import asyncio
import threading
import time

from app import security
from app.config import get_settings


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
