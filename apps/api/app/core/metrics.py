"""Prometheus-метрики (ТЗ §25)."""

from __future__ import annotations

from prometheus_client import CONTENT_TYPE_LATEST, Counter, Gauge, Histogram, generate_latest

active_exam_sessions = Gauge("active_exam_sessions", "Активные экзаменационные сессии (IN_PROGRESS + TEMP_OFFLINE)")
ws_connections = Gauge("ws_connections", "Открытые WebSocket-соединения", ["channel"])
events_total = Counter("proctoring_events_total", "Принятые события прокторинга", ["event_type", "source"])
events_per_second = Gauge("events_per_second", "События в секунду (скользящее окно 10 с)")
incidents_total = Counter("incidents_total", "Созданные инциденты", ["severity", "category"])
incident_rate = Gauge("incident_rate", "Инциденты в минуту (скользящее окно)")
evidence_upload_failures = Counter("evidence_upload_failures", "Ошибки загрузки evidence")
evidence_uploads_total = Counter("evidence_uploads_total", "Успешные загрузки evidence")
api_latency = Histogram(
    "api_latency_seconds", "Латентность REST API", ["method", "route"],
    buckets=(0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 0.8, 1.0, 2.0, 5.0),
)
api_latency_p95 = Gauge("api_latency_p95", "Оценка p95 латентности API (скользящее окно)")
http_requests_total = Counter("http_requests_total", "HTTP запросы", ["method", "route", "status"])
http_5xx_total = Counter("http_5xx_total", "HTTP 5xx ответы")
http_5xx_rate = Gauge("http_5xx_rate", "Доля 5xx за скользящее окно")
mysql_connections = Gauge("mysql_connections", "Соединения пула MySQL", ["state"])
redis_memory = Gauge("redis_memory", "Используемая память Redis, байт")
celery_queue_depth = Gauge("celery_queue_depth", "Глубина очередей Celery", ["queue"])
minio_capacity_used = Gauge("minio_capacity_used", "Использованный объём MinIO, байт", ["bucket"])
client_ai_fallback_total = Counter("client_ai_fallback_total", "Сессии с fallback WebGPU→WASM/CPU")
client_ai_fallback_rate = Gauge("client_ai_fallback_rate", "Доля активных сессий на WASM/CPU fallback")
camera_lost_total = Counter("camera_lost_total", "События CAMERA_LOST")
camera_loss_rate = Gauge("camera_loss_rate", "CAMERA_LOST в минуту")
reconnects_total = Counter("reconnects_total", "Переподключения сессий после TEMP_OFFLINE")
reconnect_rate = Gauge("reconnect_rate", "Переподключения в минуту")
autosave_latency = Histogram("autosave_latency_seconds", "Латентность autosave ответа", buckets=(0.05, 0.1, 0.2, 0.4, 0.8, 1.0, 2.0))


def render() -> tuple[bytes, str]:
    return generate_latest(), CONTENT_TYPE_LATEST
