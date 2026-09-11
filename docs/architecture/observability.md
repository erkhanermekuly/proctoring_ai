# Observability (ТЗ §25; `apps/api/app/core/metrics.py`, `logging.py`, `otel.py`, `middleware.py`)

## Метрики Prometheus

Endpoint: `GET /metrics` (без аутентификации, не входит в OpenAPI; в production ограничивается сетью/ingress). Gauge-метрики обновляются poller'ом `app/main.py::_metrics_poller` каждые 15 с; счётчики и гистограммы — в точках кода.

| Метрика ТЗ §25 | Имя в коде | Тип / labels | Источник |
|---|---|---|---|
| active_exam_sessions | `active_exam_sessions` | Gauge | poller: `COUNT(exam_sessions.status IN (IN_PROGRESS, TEMP_OFFLINE))` |
| ws_connections | `ws_connections{channel=session\|proctor}` | Gauge | `WsHub.join/leave` |
| events_per_second | `events_per_second` (+ `proctoring_events_total{event_type,source}`) | Gauge / Counter | ingestion событий (`services/risk.ingest_events`) |
| incident_rate | `incident_rate` (+ `incidents_total{severity,category}`) | Gauge / Counter | создание инцидентов |
| evidence_upload_failures | `evidence_upload_failures` (+ `evidence_uploads_total`) | Counter | media complete / worker verify |
| api_latency_p95 | `api_latency_p95` (+ `api_latency_seconds{method,route}` histogram, buckets 10 мс…5 с) | Gauge / Histogram | `CorrelationIdMiddleware` |
| http_5xx_rate | `http_5xx_rate` (+ `http_5xx_total`, `http_requests_total{method,route,status}`) | Gauge / Counter | middleware |
| mysql_connections | `mysql_connections{state=checked_out\|size}` | Gauge | poller: SQLAlchemy pool |
| redis_memory | `redis_memory` (байт) | Gauge | poller: `INFO memory.used_memory` |
| celery_queue_depth | `celery_queue_depth{queue=celery\|media\|sync\|notifications\|risk}` | Gauge | poller: `LLEN <queue>` |
| minio_capacity_used | `minio_capacity_used{bucket}` | Gauge | `Storage.bucket_usage` (worker/poller) |
| client_ai_fallback_rate | `client_ai_fallback_rate` (+ `client_ai_fallback_total`) | Gauge / Counter | `sensor.status.ai_fallback` (`session_runtime.update_sensor_status`); доля считается сервисом прокторинга по `sensor_status` активных сессий |
| camera_loss_rate | `camera_loss_rate` (+ `camera_lost_total`) | Gauge / Counter | события `CAMERA_LOST` |
| reconnect_rate | `reconnect_rate` (+ `reconnects_total`) | Gauge / Counter | `process_heartbeat` при `TEMP_OFFLINE → IN_PROGRESS` |
| — (§24 autosave p95) | `autosave_latency_seconds` histogram (50 мс…2 с) | Histogram | `PATCH /sessions/{id}/answers` |

Рекомендуемые PromQL:

```promql
histogram_quantile(0.95, sum(rate(api_latency_seconds_bucket[5m])) by (le, route))
histogram_quantile(0.95, sum(rate(autosave_latency_seconds_bucket[5m])) by (le))
sum(rate(http_5xx_total[5m])) / sum(rate(http_requests_total[5m]))
sum(rate(proctoring_events_total[1m])) by (event_type)
sum(rate(incidents_total[5m])) by (severity, category)
rate(evidence_upload_failures[15m]) / rate(evidence_uploads_total[15m])
```

## Дашборды Grafana (§25)

| Дашборд | Панели |
|---|---|
| **Экзамены** | `active_exam_sessions`, сессии по статусам, `reconnect_rate`, `camera_loss_rate`, `client_ai_fallback_rate`, autosave p95 |
| **API** | RPS по маршрутам, p50/p95/p99, `http_5xx_rate`, 4xx по кодам (`rate_limited`, `unauthorized`), `mysql_connections`, `redis_memory` |
| **Realtime** | `ws_connections` по каналам, публикации в Redis, задержка `exam.time_sync`, `events_per_second` |
| **Storage** | `minio_capacity_used` по bucket, `evidence_uploads_total`/`failures`, глубина очереди `media`, retention deleted/day |
| **AI quality** | распределение `confidence`/`quality_score` по детекторам, `unconfirmed` vs `confirmed`, `client_ai_fallback_rate`, `SCENE_QUALITY_LOW` rate, agreement AI↔review (`confirmed_incidents/rejected_incidents`) |
| **Incidents** | `incident_rate`, инциденты по severity/family, время до review (NEEDS_REVIEW → decision), очередь по экзаменам, эскалации |

Алерты (минимум): `http_5xx_rate > 1 %` 5 мин; p95 API > 500 мс 10 мин; `celery_queue_depth{media} > 1000` 10 мин; `evidence_upload_failures` рост > 5 % от загрузок; `ready` != ok; `redis_memory` > 80 % maxmemory; `active_exam_sessions` при отсутствии `events_per_second` (подозрение на потерю ingestion).

## Логи

- Формат: JSON (structlog) в stdout → Loki (или OpenSearch/ELK). В тестах — консольный рендер.
- Каждая запись содержит `timestamp` (ISO UTC), `level`, `event`, `correlation_id` (из contextvar).
- **PII и токены не логируются:** процессор `_scrub_processor` маскирует ключи `password|passwd|secret|token|authorization|cookie|otp|mfa_code|refresh`, JWT-подобные строки (`<jwt>`) и email (`<email>`). Тот же `scrub` применяется к `old/new_values` аудита.
- Middleware логирует только медленные (> 1 с) и 5xx-запросы: `slow_or_failed_request {method, route, status, ms}`.
- Рекомендуемый уровень: `LOG_LEVEL=INFO`; `DEBUG` — только локально.
- Loki-запрос по инциденту: `{app="proctoring-api"} |= "<correlation_id>"`.

## Correlation / trace ID (§25)

- `CorrelationIdMiddleware` берёт `X-Correlation-Id` или `X-Request-Id` из запроса (от gateway) либо генерирует UUID; возвращает в ответе `X-Correlation-Id` (expose в CORS) и в теле ошибок (`correlation_id`).
- Идентификатор попадает в логи, `audit_logs.correlation_id` и конверт WebSocket (`envelope.correlation_id`), что связывает REST-запрос, аудит и realtime-сообщение.
- OpenTelemetry: `OTEL_ENABLED=true` + `OTEL_EXPORTER_OTLP_ENDPOINT` включает `FastAPIInstrumentor` (исключая `metrics,health,ready`) и OTLP gRPC экспорт с `service.name = proctoring-api`, `service.version`. Trace ID можно пробрасывать в `X-Correlation-Id` на gateway для сквозной связи.

## Health-эндпоинты

| Путь | Назначение | Ответ |
|---|---|---|
| `GET /api/v1/health` | liveness (Compose HEALTHCHECK, K8s liveness) | `{status: ok, version, env, server_time}` |
| `GET /api/v1/ready` | readiness: MySQL `SELECT 1`, Redis `PING` | `{status: ok\|degraded, database, redis, server_time}` |
| `GET /api/v1/time` | серверное время для клиента | `{server_time}` |

## Мониторинг для администратора в UI (§10)

Роутер `monitoring.py` (`monitoring:read`) отдаёт агрегаты тех же метрик и состояние сервисов/очередей/хранилища (`Storage.healthy`, `redis_ping`, глубины очередей, `minio_capacity_used`), чтобы администратор видел здоровье системы без доступа к Grafana.
