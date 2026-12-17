"""Наблюдаемость (ТЗ §25): JSON-логи, метрики Prometheus, JSON-ответы на ошибки 500.

API: ``setup_observability(app)`` (вызывается из ``app.main``) включает JSON-логи, запасной
JSON-обработчик 500 и — если задан ``METRICS_PORT`` — внутренний HTTP-сервер метрик
(отдельный порт, шлюз его не проксирует) и фоновое обновление метрик состояния: сессии,
инциденты, пул БД, соединения MySQL, память Redis, доступность MySQL/Redis/MinIO.

Worker и другие процессы: ``python -m app.observability --service worker app.maintenance
--loop --interval 60`` — JSON-логи, внутренний порт метрик (``METRICS_PORT``) с возрастом
heartbeat-файла worker'а (``WORKER_HEARTBEAT_FILE``), затем запуск модуля как ``__main__``.

Переменные окружения (эксплуатация): ``METRICS_PORT`` (0/пусто — выключено),
``METRICS_ADDR`` (по умолчанию 0.0.0.0 внутри контейнера), ``METRICS_REFRESH_SECONDS``
(15), ``LOG_LEVEL``, ``LOG_FORMAT``, ``SERVICE_NAME``.
"""

import argparse
import asyncio
import json
import logging
import os
import runpy
import sys
import threading
import time
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from prometheus_client import start_http_server
from prometheus_client.core import GaugeMetricFamily, Metric
from prometheus_client.registry import REGISTRY, Collector

from app import metrics
from app.logging_config import configure_logging
from app.middleware import internal_error_body, normalize_correlation_id

logger = logging.getLogger(__name__)

DEFAULT_HEARTBEAT_FILE = "/tmp/worker-heartbeat"  # noqa: S108 - контракт worker'а
STATE_QUERY_TIMEOUT_SECONDS = 5.0
_registered: set[str] = set()
_registry_lock = threading.Lock()


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, "") or default)
    except ValueError:
        return default


def _register_once(name: str, collector: Collector) -> None:
    with _registry_lock:
        if name in _registered:
            return
        REGISTRY.register(collector)
        _registered.add(name)


# --- API ------------------------------------------------------------------------------------


async def internal_error_handler(request: Request, _: Exception) -> JSONResponse:
    """Запасной обработчик (ServerErrorMiddleware): основной путь — app.middleware."""
    correlation_id = getattr(request.state, "correlation_id", None) or normalize_correlation_id(
        None
    )
    return JSONResponse(
        status_code=500,
        content=json.loads(internal_error_body(correlation_id)),
        headers={"x-correlation-id": correlation_id, "cache-control": "no-store"},
    )


def setup_observability(app: FastAPI) -> None:
    """Регистрирует логирование, метрики и обработчик ошибок для приложения."""
    from app.config import get_settings

    service = os.environ.get("SERVICE_NAME") or "api"
    configure_logging(service)
    app.add_exception_handler(Exception, internal_error_handler)
    metrics.BUILD_INFO.labels(service, get_settings().app_version).set(1)

    inner = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(application: Any) -> AsyncIterator[Any]:
        runtime = MetricsRuntime.from_environment()
        await runtime.start()
        try:
            async with inner(application) as state:
                yield state
        finally:
            await runtime.stop()

    app.router.lifespan_context = lifespan


class DatabasePoolCollector(Collector):
    """Состояние пула SQLAlchemy этого процесса (mysql_connections со стороны приложения).

    ``open`` — открытые соединения, ``checked_out`` — выданные запросам, ``checked_in`` —
    свободные в пуле, ``overflow`` — открытые сверх DB_POOL_SIZE (до DB_MAX_OVERFLOW).
    """

    def collect(self) -> Iterator[Metric]:
        from app.db import engine

        pool = engine.sync_engine.pool
        getters = {
            name: getattr(pool, name, None)
            for name in ("size", "checkedin", "checkedout", "overflow")
        }
        if not all(callable(getter) for getter in getters.values()):
            return  # NullPool/StaticPool (тесты): статистики нет
        size = int(getters["size"]())
        raw_overflow = int(getters["overflow"]())  # QueuePool: от -size и выше
        connections = GaugeMetricFamily(
            f"{metrics.PREFIX}_db_pool_connections",
            "SQLAlchemy pool connections by state.",
            labels=["state"],
        )
        connections.add_metric(["open"], float(max(0, size + raw_overflow)))
        connections.add_metric(["checked_out"], float(getters["checkedout"]()))
        connections.add_metric(["checked_in"], float(getters["checkedin"]()))
        connections.add_metric(["overflow"], float(max(0, raw_overflow)))
        yield connections
        yield GaugeMetricFamily(
            f"{metrics.PREFIX}_db_pool_size", "Configured pool size (DB_POOL_SIZE).", value=size
        )


async def refresh_state_metrics() -> None:
    """Обновить метрики состояния: дешёвые агрегаты по индексам статусов, Redis INFO, MinIO."""
    from sqlalchemy import bindparam, text

    from app.api import probe_minio, probe_mysql, probe_redis
    from app.db import engine
    from app.evidence_storage import get_evidence_storage
    from app.models import OPEN_SESSION_STATUSES, IncidentStatus, SessionStatus
    from app.redis_client import get_redis

    session_statuses = sorted(str(item) for item in OPEN_SESSION_STATUSES)
    incident_statuses = [
        str(IncidentStatus.NEW),
        str(IncidentStatus.AUTO_GROUPED),
        str(IncidentStatus.NEEDS_REVIEW),
        str(IncidentStatus.APPEALED),
    ]
    await asyncio.gather(probe_mysql(), probe_redis(), probe_minio(get_evidence_storage()))
    try:
        async with asyncio.timeout(STATE_QUERY_TIMEOUT_SECONDS), engine.connect() as connection:
            rows = await connection.execute(
                text(
                    "SELECT status, COUNT(*) FROM exam_sessions "
                    "WHERE status IN :statuses GROUP BY status"
                ).bindparams(bindparam("statuses", expanding=True)),
                {"statuses": session_statuses},
            )
            counts = {str(status): int(count) for status, count in rows}
            for status in session_statuses:
                metrics.EXAM_SESSIONS.labels(status).set(counts.get(status, 0))
            metrics.ACTIVE_EXAM_SESSIONS.set(
                counts.get(str(SessionStatus.IN_PROGRESS), 0)
                + counts.get(str(SessionStatus.TEMP_OFFLINE), 0)
            )
            rows = await connection.execute(
                text(
                    "SELECT status, COUNT(*) FROM proctoring_incidents "
                    "WHERE status IN :statuses GROUP BY status"
                ).bindparams(bindparam("statuses", expanding=True)),
                {"statuses": incident_statuses},
            )
            counts = {str(status): int(count) for status, count in rows}
            for status in incident_statuses:
                metrics.OPEN_INCIDENTS.labels(status).set(counts.get(status, 0))
            if engine.dialect.name == "mysql":
                row = (
                    await connection.execute(text("SHOW GLOBAL STATUS LIKE 'Threads_connected'"))
                ).first()
                if row is not None:
                    metrics.MYSQL_THREADS_CONNECTED.set(float(row[1]))
                value = (await connection.execute(text("SELECT @@max_connections"))).scalar()
                if value is not None:
                    metrics.MYSQL_MAX_CONNECTIONS.set(float(value))
    except Exception:  # noqa: BLE001 - метрики не должны ронять процесс
        logger.warning("state metrics: database refresh failed", exc_info=True)
    try:
        async with asyncio.timeout(STATE_QUERY_TIMEOUT_SECONDS):
            info = await get_redis().info("memory")
        metrics.REDIS_USED_MEMORY.set(float(info.get("used_memory", 0)))
        metrics.REDIS_MAX_MEMORY.set(float(info.get("maxmemory", 0)))
    except Exception:  # noqa: BLE001
        logger.warning("state metrics: redis refresh failed", exc_info=True)
    metrics.STATE_REFRESH_TIMESTAMP.set(time.time())


class MetricsRuntime:
    """Внутренний HTTP-сервер метрик и периодическое обновление метрик состояния."""

    def __init__(self, port: int, addr: str, refresh_seconds: int) -> None:
        self.port = port
        self.addr = addr
        self.refresh_seconds = max(5, refresh_seconds)
        self._server: Any = None
        self._task: asyncio.Task[None] | None = None

    @classmethod
    def from_environment(cls) -> "MetricsRuntime":
        return cls(
            port=_env_int("METRICS_PORT", 0),
            addr=os.environ.get("METRICS_ADDR") or "0.0.0.0",  # noqa: S104 - внутренняя сеть
            refresh_seconds=_env_int("METRICS_REFRESH_SECONDS", 15),
        )

    async def start(self) -> None:
        if self.port <= 0:
            return
        _register_once("db_pool", DatabasePoolCollector())
        self._server = start_metrics_server(self.port, self.addr)
        self._task = asyncio.create_task(self._refresh_loop(), name="metrics-state-refresh")

    async def _refresh_loop(self) -> None:
        while True:
            try:
                await refresh_state_metrics()
            except Exception:  # noqa: BLE001
                logger.warning("state metrics refresh failed", exc_info=True)
            await asyncio.sleep(self.refresh_seconds)

    async def stop(self) -> None:
        if self._task is not None:
            self._task.cancel()
            with suppress(asyncio.CancelledError):
                await self._task
            self._task = None
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None


def start_metrics_server(port: int, addr: str) -> Any:
    server, _thread = start_http_server(port, addr=addr)
    logger.info("metrics endpoint listening", extra={"metrics_port": port})
    return server


# --- Worker / другие процессы ---------------------------------------------------------------


class HeartbeatFileCollector(Collector):
    """Время последнего цикла worker'а из WORKER_HEARTBEAT_FILE (Unix-время в секундах).

    Алерт: ``time() - proctoring_worker_heartbeat_timestamp_seconds > порог`` или
    отсутствие метрики (файл ещё не записан).
    """

    def __init__(self, path: str) -> None:
        self.path = Path(path)

    def collect(self) -> Iterator[Metric]:
        try:
            value = float(self.path.read_text(encoding="ascii").strip())
        except (OSError, ValueError):
            try:
                value = self.path.stat().st_mtime
            except OSError:
                return
        yield GaugeMetricFamily(
            f"{metrics.PREFIX}_worker_heartbeat_timestamp_seconds",
            "Unix time written by the worker after its last completed cycle.",
            value=value,
        )


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="python -m app.observability",
        description="Run a module as __main__ with JSON logs and an internal metrics endpoint.",
    )
    parser.add_argument("--service", default=os.environ.get("SERVICE_NAME") or "worker")
    parser.add_argument("--metrics-port", type=int, default=_env_int("METRICS_PORT", 0))
    parser.add_argument("module", help="module to run, e.g. app.maintenance")
    parser.add_argument("args", nargs=argparse.REMAINDER, help="arguments of the module")
    options = parser.parse_args(argv)

    from app.config import get_settings

    configure_logging(options.service)
    metrics.BUILD_INFO.labels(options.service, get_settings().app_version).set(1)
    if options.metrics_port > 0:
        heartbeat = os.environ.get("WORKER_HEARTBEAT_FILE") or DEFAULT_HEARTBEAT_FILE
        _register_once("heartbeat", HeartbeatFileCollector(heartbeat))
        start_metrics_server(
            options.metrics_port,
            os.environ.get("METRICS_ADDR") or "0.0.0.0",  # noqa: S104 - внутренняя сеть
        )
    sys.argv = [options.module, *options.args]
    runpy.run_module(options.module, run_name="__main__", alter_sys=True)


if __name__ == "__main__":
    main()
