"""Метрики Prometheus (ТЗ §25) и вспомогательные функции для доменов.

Метрики публикуются только на внутреннем порту (``METRICS_PORT``, см. ``app.observability``):
шлюз nginx его не проксирует, в compose порт не публикуется.

Точки интеграции для других доменов (вызовы дешёвые, не бросают исключений):
- приём событий: ``record_events_ingested(event_types)`` после успешной фиксации пакета;
- инциденты: ``record_incident_created(kind)``;
- evidence и снимки личности: ``record_evidence_upload(kind)`` /
  ``record_evidence_upload_failure(reason)``;
- heartbeat студента: ``record_heartbeat(sensors)`` (доля WASM/CPU-fallback, потеря камеры);
- WebSocket по аудитории: ``track_ws_subscription(audience)`` (контекстный менеджер);
  общее число соединений считает middleware (``ws_connection_opened/closed``);
- worker: ``record_worker_cycle(results, duration_seconds, ok)``.
"""

import functools
import logging
import time
from collections.abc import Callable, Iterable, Iterator, Mapping
from contextlib import contextmanager
from typing import Any

from prometheus_client import Counter, Gauge, Histogram, disable_created_metrics

logger = logging.getLogger(__name__)
# Ряды *_created (время создания счётчика) Prometheus не нужны, только раздувают вывод.
disable_created_metrics()

PREFIX = "proctoring"
UNMATCHED_ROUTE = "__unmatched__"
# 0.5 с и 0.8 с — целевые p95 REST и autosave (ТЗ §24).
LATENCY_BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 0.8, 1.0, 2.5, 5.0, 10.0)

# --- HTTP (middleware) -----------------------------------------------------------------------
HTTP_REQUESTS = Counter(
    f"{PREFIX}_http_requests_total",
    "HTTP requests by method, route template and status code.",
    ["method", "route", "status"],
)
HTTP_DURATION = Histogram(
    f"{PREFIX}_http_request_duration_seconds",
    "HTTP request duration by method and route template.",
    ["method", "route"],
    buckets=LATENCY_BUCKETS,
)
HTTP_SERVER_ERRORS = Counter(
    f"{PREFIX}_http_server_errors_total",
    "HTTP responses with status >= 500 (including unhandled exceptions).",
    ["method", "route"],
)
HTTP_IN_FLIGHT = Gauge(f"{PREFIX}_http_requests_in_flight", "HTTP requests being processed.")

# --- WebSocket -----------------------------------------------------------------------------
WS_CONNECTIONS = Gauge(f"{PREFIX}_ws_connections", "Open (accepted) WebSocket connections.")
WS_CONNECTIONS_OPENED = Counter(
    f"{PREFIX}_ws_connections_opened_total",
    "Accepted WebSocket connections (reconnects included).",
)
WS_SUBSCRIPTIONS = Gauge(
    f"{PREFIX}_ws_subscriptions",
    "Authorized WebSocket subscriptions by audience.",
    ["audience"],
)

# --- Домен прокторинга -------------------------------------------------------------------------
EVENTS_INGESTED = Counter(
    f"{PREFIX}_events_ingested_total",
    "Proctoring events accepted by the API (events_per_second = rate()).",
    ["event_type"],
)
INCIDENTS_CREATED = Counter(
    f"{PREFIX}_incidents_created_total", "Incidents created (incident_rate = rate()).", ["kind"]
)
EVIDENCE_UPLOADS = Counter(
    f"{PREFIX}_evidence_uploads_total", "Stored evidence/identity objects.", ["kind"]
)
EVIDENCE_UPLOAD_FAILURES = Counter(
    f"{PREFIX}_evidence_upload_failures_total", "Failed evidence/identity uploads.", ["reason"]
)
HEARTBEATS = Counter(
    f"{PREFIX}_heartbeats_total",
    "Session heartbeats by client AI engine and camera state "
    "(client_ai_fallback_rate, camera_loss_rate).",
    ["ai_engine", "camera"],
)

# HYBRID_IDENTITY: серверная проверка лица до допуска. Только итоги и время, без студентов.
IDENTITY_CHECKS = Counter(
    f"{PREFIX}_identity_checks_total",
    "Server identity checks before admission by outcome and reason.",
    ["outcome", "reason"],
)
IDENTITY_CHECK_DURATION = Histogram(
    f"{PREFIX}_identity_check_duration_seconds",
    "Wait for a model slot plus the models of one identity check.",
    buckets=(0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30),
)
IDENTITY_CHECK_WAIT = Histogram(
    f"{PREFIX}_identity_check_wait_seconds",
    "Wait of one identity check for a model slot.",
    buckets=(0.01, 0.1, 0.5, 1, 2.5, 5, 7.5, 10),
)
IDENTITY_CHECKS_WAITING = Gauge(
    f"{PREFIX}_identity_checks_waiting", "Identity checks waiting for a model slot now."
)

# --- Состояние (обновляет app.observability) ------------------------------------------------
EXAM_SESSIONS = Gauge(
    f"{PREFIX}_exam_sessions", "Not finished exam sessions by status.", ["status"]
)
ACTIVE_EXAM_SESSIONS = Gauge(
    f"{PREFIX}_active_exam_sessions", "Sessions in IN_PROGRESS or TEMP_OFFLINE."
)
OPEN_INCIDENTS = Gauge(f"{PREFIX}_incidents_open", "Incidents awaiting a decision.", ["status"])
DEPENDENCY_UP = Gauge(
    f"{PREFIX}_dependency_up", "1 if the dependency answered the last probe.", ["dependency"]
)
REDIS_USED_MEMORY = Gauge(f"{PREFIX}_redis_used_memory_bytes", "Redis used_memory.")
REDIS_MAX_MEMORY = Gauge(f"{PREFIX}_redis_maxmemory_bytes", "Redis maxmemory (0 = unlimited).")
MYSQL_THREADS_CONNECTED = Gauge(
    f"{PREFIX}_mysql_threads_connected", "MySQL Threads_connected (server-wide)."
)
MYSQL_MAX_CONNECTIONS = Gauge(f"{PREFIX}_mysql_max_connections", "MySQL max_connections.")
STATE_REFRESH_TIMESTAMP = Gauge(
    f"{PREFIX}_state_refresh_timestamp_seconds", "Unix time of the last state refresh."
)
BUILD_INFO = Gauge(f"{PREFIX}_build_info", "Build information.", ["service", "version"])

# --- Worker ----------------------------------------------------------------------------------
WORKER_CYCLES = Counter(f"{PREFIX}_worker_cycles_total", "Maintenance cycles.", ["result"])
WORKER_CYCLE_DURATION = Histogram(
    f"{PREFIX}_worker_cycle_duration_seconds",
    "Maintenance cycle duration.",
    buckets=(0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120),
)
WORKER_ACTIONS = Counter(
    f"{PREFIX}_worker_actions_total", "Rows changed by the maintenance worker.", ["action"]
)
WORKER_LAST_SUCCESS = Gauge(
    f"{PREFIX}_worker_last_success_timestamp_seconds", "Unix time of the last successful cycle."
)

_KNOWN_AI_ENGINES = frozenset({"mediapipe", "shape-detection", "webgpu", "wasm", "cpu", "none"})
_KNOWN_UPLOAD_KINDS = frozenset({"evidence", "identity", "face_reference", "question", "answer"})
_KNOWN_FAILURE_REASONS = frozenset(
    {"storage_error", "checksum_mismatch", "too_large", "invalid_media", "rejected", "other"}
)


_KNOWN_IDENTITY_OUTCOMES = frozenset({"verified", "retry", "manual_review", "unavailable"})
_KNOWN_IDENTITY_REASONS = frozenset(
    {
        "busy",
        "engine_error",
        "engine_unavailable",
        "pad_unavailable",
        "pad_uncertain",
        "pad_attack_suspected",
        "no_approved_reference",
        "reference_incompatible",
        "reference_revoked",
        "capture_invalid",
        "no_match",
        "no_face",
        "multiple_faces",
        "face_too_small",
        "image_invalid",
    }
)


def _bounded(value: object, known: frozenset[str], fallback: str = "other") -> str:
    text = str(value or "").strip().lower()
    return text if text in known else fallback


def _event_type_label(event_type: object) -> str:
    # Каталог событий ограничен (ТЗ §34); неизвестные значения схлопываются в "other".
    from app.event_catalog import EVENT_TYPES

    text = str(event_type or "")
    return text if text in EVENT_TYPES else "other"


def _safe(function: Callable[..., None]) -> Callable[..., None]:
    """Метрики не должны ломать запрос: исключение помощника только пишется в debug-лог."""

    @functools.wraps(function)
    def wrapper(*args: Any, **kwargs: Any) -> None:
        try:
            function(*args, **kwargs)
        except Exception:  # noqa: BLE001
            logger.debug("metrics helper %s failed", function.__name__, exc_info=True)

    return wrapper


@_safe
def record_events_ingested(event_types: Iterable[str]) -> None:
    """Учесть принятые (новые, не повторные) события пакета."""
    for event_type in event_types:
        EVENTS_INGESTED.labels(_event_type_label(event_type)).inc()


@_safe
def record_incident_created(kind: str) -> None:
    """Учесть созданный инцидент (AUTO / MANUAL / TECHNICAL)."""
    INCIDENTS_CREATED.labels(_bounded(kind, frozenset({"auto", "manual", "technical"}))).inc()


@_safe
def record_evidence_upload(kind: str = "evidence") -> None:
    """Учесть сохранённый объект (evidence | identity | face_reference | question | answer)."""
    EVIDENCE_UPLOADS.labels(_bounded(kind, _KNOWN_UPLOAD_KINDS)).inc()


@_safe
def record_evidence_upload_failure(reason: str = "other") -> None:
    """Учесть неудачную загрузку: storage_error | checksum_mismatch | too_large |
    invalid_media | rejected | other."""
    EVIDENCE_UPLOAD_FAILURES.labels(_bounded(reason, _KNOWN_FAILURE_REASONS)).inc()


@_safe
def record_heartbeat(sensors: Mapping[str, Any] | None) -> None:
    """Учесть heartbeat с блоком ``sensors`` (contracts: ai_engine, camera).

    camera: ``active`` -> ok; ``inactive``/``stopped``/``unavailable`` -> lost;
    ``not_required``/``disabled`` -> off; прочее -> unknown.
    """
    sensors = sensors or {}
    engine = _bounded(sensors.get("ai_engine"), _KNOWN_AI_ENGINES, "unknown")
    camera_value = sensors.get("camera")
    if camera_value in (True, "active"):
        camera = "ok"
    elif camera_value in (False, "inactive", "stopped", "unavailable"):
        camera = "lost"
    elif camera_value in ("not_required", "disabled"):
        camera = "off"
    else:
        camera = "unknown"
    HEARTBEATS.labels(engine, camera).inc()


@_safe
def record_identity_check(outcome: str, reason: str | None) -> None:
    """Учесть итог серверной проверки личности; неизвестная причина — ``other``."""
    IDENTITY_CHECKS.labels(
        _bounded(outcome, _KNOWN_IDENTITY_OUTCOMES),
        _bounded(reason, _KNOWN_IDENTITY_REASONS) if reason else "none",
    ).inc()


def ws_connection_opened() -> None:
    WS_CONNECTIONS.inc()
    WS_CONNECTIONS_OPENED.inc()


def ws_connection_closed() -> None:
    WS_CONNECTIONS.dec()


@contextmanager
def track_ws_subscription(audience: str) -> Iterator[None]:
    """Обернуть время жизни авторизованной подписки (student | review)."""
    label = _bounded(audience, frozenset({"student", "review"}))
    WS_SUBSCRIPTIONS.labels(label).inc()
    try:
        yield
    finally:
        WS_SUBSCRIPTIONS.labels(label).dec()


@_safe
def record_worker_cycle(
    results: Mapping[str, int] | None, duration_seconds: float, ok: bool = True
) -> None:
    """Учесть цикл worker'а: число изменённых строк по действиям и длительность."""
    WORKER_CYCLES.labels("ok" if ok else "error").inc()
    WORKER_CYCLE_DURATION.observe(max(0.0, float(duration_seconds)))
    for action, count in (results or {}).items():
        if isinstance(count, int) and count > 0:
            WORKER_ACTIONS.labels(str(action)[:40]).inc(count)
    if ok:
        WORKER_LAST_SUCCESS.set(time.time())
