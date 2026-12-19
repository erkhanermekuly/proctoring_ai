import asyncio
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import urllib3
from fastapi import APIRouter, Depends, Response, status
from minio import Minio
from pydantic import BaseModel
from sqlalchemy import text

from app import metrics
from app.config import get_settings
from app.db import engine
from app.evidence_storage import EvidenceStorage, MinioEvidenceStorage, get_evidence_storage
from app.processing_policy import POLICY_VERSIONS
from app.redis_client import get_redis
from app.schemas import DependencyState, HealthResponse, ReadinessResponse
from app.timeutils import utc_now

router = APIRouter()
PROBE_TIMEOUT_SECONDS = 2.0

# MinIO-клиент синхронный: проба выполняется в отдельном потоке. Один поток, одно соединение
# и флаг «проба уже идёт» — зависший MinIO не накапливает потоки и соединения при частом
# опросе /ready; у клиента пробы короткие таймауты и нет повторов (в отличие от клиента
# загрузок с таймаутом 5 минут).
_probe_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="ready-minio")
_probe_running = threading.Lock()
_probe_client: Minio | None = None


class ProcessingPolicyResponse(BaseModel):
    """Профиль обработки этого origin. Браузер читает его до входа и до любых разрешений."""

    profile: str
    policy_version: str


@router.get("/processing-policy", response_model=ProcessingPolicyResponse, tags=["system"])
async def processing_policy(response: Response) -> ProcessingPolicyResponse:
    response.headers["Cache-Control"] = "no-store"
    profile = get_settings().processing_profile
    return ProcessingPolicyResponse(profile=profile, policy_version=POLICY_VERSIONS[profile])


@router.get("/health", response_model=HealthResponse, tags=["system"])
async def health() -> HealthResponse:
    settings = get_settings()
    return HealthResponse(
        status="ok",
        service=settings.app_name,
        version=settings.app_version,
        timestamp=utc_now(),
    )


def _state(ok: bool, name: str) -> DependencyState:
    metrics.DEPENDENCY_UP.labels(name).set(1 if ok else 0)
    if ok:
        return DependencyState(status="ok")
    return DependencyState(status="error", detail="unavailable")


async def probe_mysql() -> DependencyState:
    try:
        async with asyncio.timeout(PROBE_TIMEOUT_SECONDS), engine.connect() as connection:
            await connection.execute(text("SELECT 1"))
        return _state(True, "mysql")
    except Exception:  # noqa: BLE001 - readiness must not leak connection details
        return _state(False, "mysql")


async def probe_redis() -> DependencyState:
    try:
        async with asyncio.timeout(PROBE_TIMEOUT_SECONDS):
            await get_redis().ping()
        return _state(True, "redis")
    except Exception:  # noqa: BLE001
        return _state(False, "redis")


def _minio_probe_client() -> Minio:
    global _probe_client
    if _probe_client is None:
        settings = get_settings()
        http_client = urllib3.PoolManager(
            timeout=urllib3.Timeout(connect=1.0, read=PROBE_TIMEOUT_SECONDS),
            retries=False,
            maxsize=1,
        )
        _probe_client = Minio(
            settings.minio_endpoint,
            access_key=settings.minio_access_key,
            secret_key=settings.minio_secret_key,
            secure=settings.minio_secure,
            region=settings.minio_region,
            http_client=http_client,
        )
    return _probe_client


def _probe_function(storage: EvidenceStorage) -> Callable[[], Any] | None:
    """Проверка хранилища: для MinIO — HEAD bucket отдельным клиентом с короткими
    таймаутами; для других реализаций — их ``ping()``; без ``ping`` проверять нечего."""
    if isinstance(storage, MinioEvidenceStorage):
        client, bucket = _minio_probe_client(), storage.bucket
        return lambda: client.bucket_exists(bucket)
    ping = getattr(storage, "ping", None)
    return ping if callable(ping) else None


def _run_probe(function: Callable[[], Any]) -> Any:
    try:
        return function()
    finally:
        _probe_running.release()


async def probe_minio(storage: EvidenceStorage) -> DependencyState:
    function = _probe_function(storage)
    if function is None:
        return DependencyState(status="ok")
    if not _probe_running.acquire(blocking=False):
        # Предыдущая проба ещё висит (MinIO не отвечает): новую не запускаем.
        return _state(False, "minio")
    try:
        future = asyncio.get_running_loop().run_in_executor(_probe_executor, _run_probe, function)
    except BaseException:
        _probe_running.release()
        raise
    try:
        async with asyncio.timeout(PROBE_TIMEOUT_SECONDS):
            result = await future
    except Exception:  # noqa: BLE001 - таймаут, сеть, отказ в доступе
        return _state(False, "minio")
    # bucket_exists() == False: бакета нет, загрузки evidence упадут.
    return _state(result is not False, "minio")


@router.get("/ready", response_model=ReadinessResponse, tags=["system"])
async def readiness(
    response: Response,
    storage: EvidenceStorage = Depends(get_evidence_storage),  # noqa: B008
) -> ReadinessResponse:
    # Общие пул соединений и Redis-клиент: /ready без авторизации не должен создавать
    # новые подключения на каждый опрос балансировщика. MinIO входит в готовность: без него
    # не сохраняются evidence и снимки личности (клиент повторит загрузку позже).
    mysql_state, redis_state, minio_state = await asyncio.gather(
        probe_mysql(), probe_redis(), probe_minio(storage)
    )
    dependencies = {"mysql": mysql_state, "redis": redis_state, "minio": minio_state}
    is_ready = all(item.status == "ok" for item in dependencies.values())
    if not is_ready:
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return ReadinessResponse(
        status="ready" if is_ready else "not_ready",
        dependencies=dependencies,
        timestamp=utc_now(),
    )
