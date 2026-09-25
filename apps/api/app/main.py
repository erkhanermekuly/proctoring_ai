"""FastAPI-приложение платформы прокторинга (ТЗ §6, §17)."""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import AsyncIterator

from fastapi import FastAPI, Response
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import func, select

from .api.v1.router import api_router
from .core import metrics
from .core.config import settings
from .core.db import dispose_engine, get_engine, get_session_factory
from .core.errors import install_error_handlers
from .core.logging import configure_logging, get_logger
from .core.middleware import CorrelationIdMiddleware, SecurityHeadersMiddleware
from .core.redis import close_redis, get_redis
from .core.states import SessionStatus
from .ws.hub import hub
from .ws.routes import router as ws_router

log = get_logger("app")


def _counter_total(counter) -> float:  # noqa: ANN001
    """Сумма значений счётчика по всем label-комбинациям."""
    total = 0.0
    for metric in counter.collect():
        for sample in metric.samples:
            if sample.name.endswith("_total"):
                total += float(sample.value)
    return total


async def _metrics_poller() -> None:
    """Периодически обновляет gauge-метрики и скользящие rate-метрики (ТЗ §25)."""
    from sqlalchemy import String, cast

    from .models.exam import ExamSession

    interval = 15.0
    prev = {"events": _counter_total(metrics.events_total), "incidents": _counter_total(metrics.incidents_total), "camera": _counter_total(metrics.camera_lost_total), "reconnects": _counter_total(metrics.reconnects_total)}
    while True:
        await asyncio.sleep(interval)
        try:
            cur = {"events": _counter_total(metrics.events_total), "incidents": _counter_total(metrics.incidents_total), "camera": _counter_total(metrics.camera_lost_total), "reconnects": _counter_total(metrics.reconnects_total)}
            metrics.events_per_second.set(max(0.0, cur["events"] - prev["events"]) / interval)
            metrics.incident_rate.set(max(0.0, cur["incidents"] - prev["incidents"]) * 60 / interval)
            metrics.camera_loss_rate.set(max(0.0, cur["camera"] - prev["camera"]) * 60 / interval)
            metrics.reconnect_rate.set(max(0.0, cur["reconnects"] - prev["reconnects"]) * 60 / interval)
            prev = cur
            async with get_session_factory()() as db:
                active_q = ExamSession.status.in_([SessionStatus.IN_PROGRESS, SessionStatus.TEMP_OFFLINE])
                active = (await db.execute(select(func.count()).select_from(ExamSession).where(active_q))).scalar_one() or 0
                metrics.active_exam_sessions.set(active)
                fallback = 0
                if active:
                    fallback = (await db.execute(select(func.count()).select_from(ExamSession).where(active_q, cast(ExamSession.sensor_status, String).ilike('%"ai_fallback": true%')))).scalar_one() or 0
                metrics.client_ai_fallback_rate.set((fallback / active) if active else 0.0)
            engine = get_engine()
            pool = engine.pool
            with contextlib.suppress(Exception):
                metrics.mysql_connections.labels("checked_out").set(pool.checkedout())  # type: ignore[attr-defined]
                metrics.mysql_connections.labels("size").set(pool.size())  # type: ignore[attr-defined]
            r = get_redis()
            if r is not None:
                with contextlib.suppress(Exception):
                    info = await r.info("memory")
                    metrics.redis_memory.set(int(info.get("used_memory", 0)))
                    for q in ("celery", "media", "sync", "notifications", "risk"):
                        metrics.celery_queue_depth.labels(q).set(int(await r.llen(q)))
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            log.debug("metrics_poller_error", error=str(exc))


#: Значения секретов из репозитория. Годятся для стенда, но в production означают,
#: что подписать токен и войти под любым пользователем сможет каждый, кто видел исходники.
_DEFAULT_SECRETS = frozenset({"dev-only-secret-change-me-please-32-bytes!!", "change-me-minio-secret"})


def check_production_secrets() -> None:
    """В production не стартуем с секретами по умолчанию (ТЗ §22). Вынесено из lifespan ради тестируемости."""
    if not settings.is_production:
        return
    weak = [name for name, value in (("JWT_SECRET", settings.jwt_secret), ("MINIO_SECRET_KEY", settings.minio_secret_key)) if value in _DEFAULT_SECRETS]
    if weak:
        raise RuntimeError(f"Секреты по умолчанию недопустимы в production: {', '.join(weak)}. Задайте собственные значения перед запуском.")


@contextlib.asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    configure_logging(settings.log_level, json_output=not settings.is_test)
    await hub.start()
    poller = asyncio.create_task(_metrics_poller()) if settings.metrics_enabled and not settings.is_test else None
    if settings.otel_enabled:
        with contextlib.suppress(Exception):
            from .core.otel import setup_otel

            setup_otel(app)
    check_production_secrets()
    log.info("app_started", env=settings.app_env, version=settings.app_version)
    try:
        yield
    finally:
        if poller:
            poller.cancel()
            with contextlib.suppress(Exception):
                await poller
        await hub.stop()
        await close_redis()
        await dispose_engine()


def create_app() -> FastAPI:
    app = FastAPI(
        title="Платформа онлайн-прокторинга — API",
        version=settings.app_version,
        description="REST/WebSocket API по ТЗ «Платформа онлайн-прокторинга и контролируемых дистанционных экзаменов». Все timestamps — UTC.",
        docs_url=None if settings.is_production else "/docs",
        redoc_url=None if settings.is_production else "/redoc",
        openapi_url=f"{settings.api_prefix}/openapi.json",
        lifespan=lifespan,
    )
    app.add_middleware(SecurityHeadersMiddleware)
    app.add_middleware(CorrelationIdMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["X-Correlation-Id"],
    )
    install_error_handlers(app)
    app.include_router(api_router, prefix=settings.api_prefix)
    app.include_router(ws_router, prefix=settings.api_prefix)

    @app.get("/metrics", include_in_schema=False)
    async def prometheus_metrics() -> Response:
        body, content_type = metrics.render()
        return Response(content=body, media_type=content_type)

    return app


app = create_app()
