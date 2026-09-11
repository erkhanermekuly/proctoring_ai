# Observability (ТЗ §25, SLO §28)

Стек пилота: Prometheus `v2.51.0` → Grafana `10.4.0` (provisioning: datasources + 6 дашбордов), Loki `2.9.8` + Promtail (docker logs → Loki), экспортеры `mysqld-exporter`, `redis_exporter`, `node-exporter`, MinIO `/minio/v2/metrics/cluster|bucket`. Запуск: `make up-monitoring` (профиль `monitoring`), Grafana — `http://localhost:${GRAFANA_PORT}` (по умолчанию 3031, admin / `GRAFANA_ADMIN_PASSWORD`). В Kubernetes — `ServiceMonitor` из Helm-чарта + kube-prometheus-stack.

## Метрики ТЗ §25 → источник → дашборд

| Метрика ТЗ | Prometheus | Источник | Дашборд |
|---|---|---|---|
| active_exam_sessions | `active_exam_sessions` | api (`_metrics_poller`) | exams, realtime |
| ws_connections | `ws_connections{channel}` | api (`ws/hub`) | realtime |
| events_per_second | `events_per_second`, `proctoring_events_total{event_type,source}` | api (ingest events) | exams, ai-quality, incidents |
| incident_rate | `incident_rate`, `incidents_total{severity,category}` | api (risk/incidents) | incidents, ai-quality |
| evidence_upload_failures | `evidence_upload_failures_total`, `evidence_uploads_total` | api (media) | storage, incidents |
| api_latency_p95 | `histogram_quantile(0.95, rate(api_latency_seconds_bucket[5m]))` (+ gauge `api_latency_p95`) | api middleware | api |
| http_5xx_rate | `rate(http_requests_total{status=~"5.."})/rate(http_requests_total)` (+ `http_5xx_total`) | api middleware | api |
| mysql_connections | `mysql_connections{state}` (пул API) и `mysql_global_status_threads_connected` | api, mysqld-exporter | storage |
| redis_memory | `redis_memory`, `redis_memory_used_bytes` | api, redis-exporter | storage |
| celery_queue_depth | `celery_queue_depth{queue}` (LLEN очередей Redis) | api poller | storage |
| minio_capacity_used | `minio_capacity_used{bucket}`, `minio_cluster_capacity_usable_*`, `minio_bucket_usage_total_bytes` | api, MinIO | storage |
| client_ai_fallback_rate | `client_ai_fallback_rate`, `client_ai_fallback_total` | api (sensor.status) | ai-quality, exams |
| camera_loss_rate | `camera_loss_rate`, `camera_lost_total` | api (events) | exams, ai-quality |
| reconnect_rate | `reconnect_rate`, `reconnects_total` | api (session_runtime) | exams, realtime |
| autosave | `autosave_latency_seconds` | api (answers) | exams |

Дашборды (`grafana/dashboards/*.json`, folder «Proctoring»): **exams**, **api**, **realtime**, **storage**, **ai-quality**, **incidents** — ровно набор ТЗ §25.

## SLO и алерты (`prometheus/alerts.yml`)

| SLO (ТЗ §24/§28) | Алерт | Порог |
|---|---|---|
| REST p95 ≤ 500 мс | `APILatencyP95High` | p95 > 0.5 s, 5m |
| Autosave p95 ≤ 800 мс | `AutosaveLatencyP95High` | p95 > 0.8 s, 5m |
| Availability 99.9% | `HTTP5xxRateHigh`, `TargetDown`, `APIReadinessDegraded` | 5xx > 1%, up==0 2m |
| Нет потери сессий | `ActiveSessionsDropped`, `ReconnectRateHigh`, `CameraLossRateHigh`, `EventIngestionStalled` | падение > 50% за 5m; > 10/мин; > 5/мин |
| Evidence сохраняется | `EvidenceUploadFailures`, `EvidenceUploadFailureRatioHigh`, `MinIOCapacityHigh`, `MinIONodeOffline` | > 5/10m; > 5%; < 15% free |
| Очереди не растут (§29) | `CeleryQueueDepthHigh`, `CeleryQueueGrowing` | > 1000; рост 15m |
| Data tier | `MySQLConnectionsHigh`, `MySQLPoolExhausted`, `RedisMemoryHigh`, `BinlogNotEnabled`, `NodeDiskAlmostFull` | 80%, 90%, 85%, log_bin=0, < 10% |
| AI fallback | `ClientAIFallbackRateHigh` | > 50%, 10m (info) |

Маршрутизация уведомлений — Alertmanager (раскомментировать блок `alerting` в `prometheus.yml`; в K8s — kube-prometheus-stack). Error budget при 99.9% — 43 мин/мес; burn-rate панели можно добавить на основе `http_requests_total`.

## Логи

Promtail собирает stdout всех контейнеров проекта `proctoring` (label compose), парсит JSON structlog (`level`, `event`, `correlation_id` → structured metadata) и JSON access-log gateway. Маскирование `Bearer …`/`"token":"…"` — страховка; приложение обязано не писать PII/токены (ТЗ §25). Поиск запроса «насквозь»: `{service=~"api|gateway"} |= "<correlation_id>"`. Retention Loki — 14 дней (`limits_config.retention_period`).

## Trace

`OTEL_ENABLED=true` + `OTEL_EXPORTER_OTLP_ENDPOINT` (apps/api/app/core/otel.py) → любой OTLP-коллектор (Tempo/Jaeger); в compose коллектор не включён (ресурсы пилота 4 CPU / 8 ГБ).
