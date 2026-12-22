# Monitoring, logs and alerts

ТЗ §25: Prometheus metrics, Grafana dashboards (exams, API, realtime, storage, AI quality,
incidents), centralized logs, a correlation id for every request, no PII or tokens in application
logs.

## Structured logs

- **API and worker** write one JSON object per line to stderr (`app/logging_config.py`):
  `ts` (UTC, ms), `level`, `logger`, `service` (`api`/`worker`/…), `message`, `correlation_id`,
  plus structured fields. Exceptions add `exc_type` and `exception` (traceback).
  `LOG_FORMAT=text` gives a human-readable format for local work; `LOG_LEVEL` sets the level.
- **Access log** (`app.access`, written by `app/middleware.py`; uvicorn's own access log is off):
  `method`, `route` (template, e.g. `/api/v1/sessions/{session_id}/answers`), `status`,
  `duration_ms`, `correlation_id`. No real path, no query string (searches contain e-mail
  addresses and names), no IP or User-Agent. `/health` and `/ready` probes are logged at DEBUG.
  HTTP client libraries (`httpx`, `urllib3`) log at WARNING only (their INFO lines contain full
  URLs of integration endpoints).
- **Unhandled errors**: logged with traceback and correlation id; the client receives
  `500 {"detail": {"code": "INTERNAL_ERROR", "message": "Internal server error", "correlation_id": "…"}}`
  with the `X-Correlation-Id` header - support can find the log line from a user's screenshot.
- **Gateway** (nginx): JSON access log `ts, service=web, remote_addr, method, path, status, bytes,
  request_time_s, upstream_time_s, correlation_id, tls, protocol`. `path` is the request path
  without the query string; `/api/v1/media/<token>` is logged as `/api/v1/media/:token`. No
  Referer/User-Agent. nginx's error log stays in nginx's text format.
- **Correlation id**: nginx takes a valid client `X-Correlation-Id` (`[A-Za-z0-9._-]{1,64}`) or
  its `$request_id` and passes it to the API; the API uses it in logs, in `audit_logs.correlation_id`
  and in the response header. One id links gateway log, API log and audit record.
- The `migrate` job logs through alembic's own text format (one-shot job).

### Shipping logs (Loki, optional)

Container logs stay in Docker's json-file driver (20 MB × 5 per container). To centralize them,
run Grafana Alloy (or Promtail) with Docker service discovery on the host and push to Loki:

```river
discovery.docker "containers" { host = "unix:///var/run/docker.sock" }
discovery.relabel "proctoring" {
  targets = discovery.docker.containers.targets
  rule { source_labels = ["__meta_docker_container_label_com_docker_compose_project"] regex = "proctoring" action = "keep" }
  rule { source_labels = ["__meta_docker_container_label_com_docker_compose_service"] target_label = "service" }
}
loki.source.docker "proctoring" {
  host = "unix:///var/run/docker.sock"
  targets = discovery.relabel.proctoring.output
  forward_to = [loki.process.json.receiver]
}
loki.process "json" {
  stage.json { expressions = { level = "level", correlation_id = "correlation_id", route = "route" } }
  stage.labels { values = { level = "" } }      // keep correlation_id/route as parsed fields, not labels
  forward_to = [loki.write.default.receiver]
}
loki.write "default" { endpoint { url = "http://loki.internal:3100/loki/api/v1/push" } }
```

Search by correlation id: `{service=~"api|web"} | json | correlation_id="<id>"`. Retention of log
storage must not exceed the retention of the personal data they may reference (IP addresses in the
gateway log).

## Metrics

API replicas and the worker expose Prometheus text on an **internal port 9100**
(`METRICS_PORT`); it is not published and the gateway does not proxy it (`/metrics` through the
gateway → 404). Mapping of the ТЗ §25 list:

| ТЗ metric | Prometheus series (source) |
|---|---|
| active_exam_sessions | `proctoring_active_exam_sessions`, `proctoring_exam_sessions{status}` (API, cheap `GROUP BY status` every `METRICS_REFRESH_SECONDS`) |
| ws_connections | `proctoring_ws_connections` (API middleware, accepted and open), `proctoring_ws_subscriptions{audience}` (realtime helper) |
| events_per_second | `rate(proctoring_events_ingested_total[1m])` by `event_type` (helper `record_events_ingested`) |
| incident_rate | `rate(proctoring_incidents_created_total[…])` by `kind` (helper), `proctoring_incidents_open{status}` (API refresh) |
| evidence_upload_failures | `proctoring_evidence_upload_failures_total{reason}`, successes `proctoring_evidence_uploads_total{kind}` (helpers) |
| api_latency_p95 | `histogram_quantile(0.95, sum by (le) (rate(proctoring_http_request_duration_seconds_bucket[5m])))` (buckets at 0.5 s and 0.8 s = ТЗ targets) |
| http_5xx_rate | `proctoring_http_server_errors_total`, `proctoring_http_requests_total{status}` |
| mysql_connections | `proctoring_mysql_threads_connected`, `proctoring_mysql_max_connections` (API refresh), pool per replica `proctoring_db_pool_connections{state}` |
| redis_memory | `proctoring_redis_used_memory_bytes`, `proctoring_redis_maxmemory_bytes` |
| celery_queue_depth | not applicable: no Celery; the maintenance worker is monitored by `proctoring_worker_heartbeat_timestamp_seconds`, `proctoring_worker_cycles_total`, `proctoring_worker_actions_total{action}` |
| minio_capacity_used | MinIO's own metrics (`minio_bucket_usage_total_bytes`, `minio_cluster_capacity_usable_*`), scraped from `minio:9000` on the internal network |
| client_ai_fallback_rate | `proctoring_heartbeats_total{ai_engine}` (helper `record_heartbeat`): share of heartbeats whose engine is not `mediapipe`/`webgpu` |
| camera_loss_rate | `proctoring_heartbeats_total{camera="lost"}` share, plus `CAMERA_LOST` events |
| identity checks (`HYBRID_IDENTITY`) | `proctoring_identity_checks_total{outcome,reason}`, `proctoring_identity_check_duration_seconds`, `proctoring_identity_check_wait_seconds`, `proctoring_identity_checks_waiting`; no student, attempt or similarity |
| reconnect_rate | `rate(proctoring_ws_connections_opened_total)` and `sync-state` calls per minute |

Also: `proctoring_dependency_up{dependency}` (MySQL/Redis/MinIO probes), `proctoring_build_info`,
process CPU/memory/fds, node-exporter host metrics and the backup textfile metrics
(`proctoring_backup_*`, written by `infra/backup/backup.sh`).

Labels are bounded: routes are templates (unknown paths → `__unmatched__`), event types come from
the catalog (`other` otherwise), reasons/engines/audiences from fixed sets.

## Monitoring profile

```sh
dc --profile monitoring up -d        # needs GRAFANA_ADMIN_PASSWORD and BACKUP_METRICS_DIR in .env
ssh -L 3000:127.0.0.1:3000 -L 9090:127.0.0.1:9090 ops@exam-server   # Grafana / Prometheus via SSH tunnel
```

- **Prometheus** (`infra/monitoring/prometheus/prometheus.yml`): API replicas and the worker are
  discovered through Docker DNS (`dns_sd_configs`, every A record of the service name - verified
  with 3 replicas of `compose.ha.yml`), MinIO cluster/bucket metrics, node-exporter, 15 days of
  retention (`PROMETHEUS_RETENTION`).
- **Alert rules** (`infra/monitoring/prometheus/rules/proctoring.yml`): API down, dependency down,
  5xx > 2 %, REST p95 > 500 ms, autosave p95 > 800 ms, worker down / heartbeat stale (> 5 min) /
  missing, backup older than 30 min / metric missing, host disk < 15 % (warning) and < 5 %
  (critical), MinIO capacity < 15 %, MySQL connections > 80 %, Redis memory > 80 %, evidence upload
  failures > 10 %.
- **Alertmanager**: routes everything to receiver `ops`, which has no integration by default
  (alerts are visible in its UI and in Grafana). <a id="alert-delivery"></a>Before production
  configure e-mail (`email_configs`, SMTP password from a mounted file) or a webhook to an internal
  relay (Telegram/Mattermost) in `infra/monitoring/alertmanager/alertmanager.yml`.
- **Grafana**: datasource and six dashboards are provisioned read-only (folder *Proctoring*):
  API, Exams, Realtime, Storage, AI quality, Incidents. They are generated by
  `infra/monitoring/grafana/generate_dashboards.py` (CI checks that the committed JSON matches).
  Anonymous access and sign-up are disabled; the container refuses to start without
  `GRAFANA_ADMIN_PASSWORD`.
- **node-exporter**: host filesystems/CPU/memory and the textfile directory `BACKUP_METRICS_DIR`
  (create it, owned by the backup user, mode 0755).

## Runbook

- <a id="api-down"></a>**API down**: `dc ps api`, `dc logs --tail=200 api`; the container restarts
  automatically; check `/api/v1/ready` for the failing dependency.
- <a id="dependency-down"></a>**Dependency down**: MySQL/Redis/MinIO container health and disk space;
  while MinIO is down evidence uploads fail (clients keep an encrypted retry queue), answers and
  events are unaffected.
- <a id="5xx"></a>**5xx rate**: find the route in the API dashboard, then the error lines:
  `dc logs api | grep '"level": "error"'`; use the `correlation_id` from a user's error message.
- <a id="latency"></a>**Latency**: check MySQL connections/pool saturation, Redis memory, CPU
  limits (`API_CPUS`); scale API replicas ([scaling.md](scaling.md)).
- <a id="identity-checks"></a>**Identity checks** (`HYBRID_IDENTITY`): `BUSY` means the queue is full or
  the wait exceeded 10 s; the students go to a staff member. Send more staff to the room, then raise
  `API_CPUS`, `FACE_ANALYSIS_CONCURRENCY` or the number of replicas. `ENGINE_ERROR`: check the API log
  (`hybrid identity check failed`) and set the pause if it lasts. Never switch the profile.
- <a id="worker"></a>**Worker**: without it sessions are not auto-submitted after the deadline and
  retention stops. `dc logs worker`; the healthcheck restarts nothing by itself - `dc restart worker`.
- <a id="disk"></a>**Disk**: MySQL binlogs (`MYSQL_BINLOG_EXPIRE_SECONDS`), MinIO data, Docker logs,
  backup root (`BACKUP_RETENTION_DAYS`).
- <a id="storage"></a>**Evidence upload failures**: MinIO health/capacity, `minio-init` account
  (`dc up minio-init`), API logs with `route=/api/v1/sessions/{session_id}/evidence…`.
