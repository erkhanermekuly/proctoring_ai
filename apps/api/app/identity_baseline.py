"""Short-lived, encrypted face templates for repeat comparisons during one attempt."""

import asyncio
import hashlib
from collections import OrderedDict
from functools import lru_cache
from threading import BoundedSemaphore, Lock
from time import monotonic

from fastapi.concurrency import run_in_threadpool

from app.config import get_settings
from app.evidence_storage import EvidenceStorage, ObjectNotFoundError
from app.face_engine import FaceEngine, analyze_face, open_embedding, seal_embedding

# The caller must recheck access, expiry and review status even for a cache hit.
_TTL = 60
_CAPACITY = 1024
Key = tuple[str, str, str, str, str]
_cache: OrderedDict[Key, tuple[float, str]] = OrderedDict()
_lock = Lock()


@lru_cache
def probe_slots() -> BoundedSemaphore:
    # Bound the backlog of JPEGs waiting for the shared CPU pool. Enrollment and
    # pre-exam captures can still queue when background probes are saturated.
    return BoundedSemaphore(2 * get_settings().face_analysis_concurrency)


def _expire(key: Key, deadline: float) -> None:
    with _lock:
        if key in _cache and _cache[key][0] == deadline:
            del _cache[key]


async def baseline_embedding(
    storage: EvidenceStorage,
    engine: FaceEngine,
    session_id: str,
    user_id: str,
    check_id: str,
    object_key: str,
    sha256: str,
    size: int,
) -> tuple[float, ...] | None:
    key = (session_id, user_id, check_id, sha256, engine.model_version)
    with _lock:
        cached = _cache.get(key)
    if cached and cached[0] > monotonic():
        template = open_embedding(cached[1])
        if template is not None:
            return template

    if not 0 < size <= get_settings().identity_check_max_bytes:
        return None
    try:
        image = await run_in_threadpool(lambda: b"".join(storage.open(object_key, length=size)))
    except ObjectNotFoundError:
        return None
    if len(image) != size or hashlib.sha256(image).hexdigest() != sha256:
        return None
    template = (await analyze_face(engine, image)).embedding
    if template is None:
        return None
    sealed = seal_embedding(template)
    deadline = monotonic() + _TTL
    with _lock:
        _cache[key] = (deadline, sealed)
        _cache.move_to_end(key)
        if len(_cache) > _CAPACITY:
            _cache.popitem(last=False)
    asyncio.get_running_loop().call_later(_TTL, _expire, key, deadline)
    return template
