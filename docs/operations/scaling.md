# Scaling, HA and load testing

## Stateless API, single-node data services

The API is stateless: authentication is JWT + refresh cookie (no server sessions), realtime
fan-out for `/api/v1/ws/...` goes through Redis Pub/Sub, so any replica can serve any request or
WebSocket connection and no sticky sessions are needed. MySQL pool limits are configurable per
replica with `DB_POOL_SIZE`, `DB_MAX_OVERFLOW`, `DB_POOL_TIMEOUT_SECONDS`.

The compose stack (`infra/docker/compose.yml`) runs MySQL, Redis and MinIO as **single nodes**.
It is the pilot topology (ТЗ: pilot = Compose, production = Kubernetes) and does not provide the
99.9 % availability target on its own: a failure of the docker host or of any data service stops
the service. Recovery relies on `restart: unless-stopped`, backups and PITR
(backup-restore.md).

## HA overlay (`compose.ha.yml`)

```sh
docker compose --env-file .env -f infra/docker/compose.yml -f infra/docker/compose.ha.yml up -d --build
```

- `api` runs with `deploy.replicas: 3`. The base file publishes no API port; nginx in the web
  image resolves the `api` service name through Docker's embedded DNS (`resolver 127.0.0.11`,
  short TTL) and round-robins across the replica IPs, so replicas can be added or restarted
  without touching nginx. Only the gateway has a fixed address, so `FORWARDED_ALLOW_IPS` stays a
  single IP. Prometheus discovers each replica the same way (verified with 3 replicas: three
  `proctoring-api` targets up). Use `/api/v1/ready` through the gateway to check dependencies.
- `migrate` keeps `deploy.replicas: 1` and runs exactly once per `up` (one-shot,
  `restart: "no"`); api/worker depend on its successful completion, so a failed migration keeps
  the previous containers stopped instead of starting an inconsistent API.
- `worker` keeps one replica: the maintenance loop (finalizing expired sessions, purging
  evidence) is not partitioned; two loops would race on the same rows.
- MySQL, Redis and MinIO stay single-node in this overlay. Connection budget:
  3 x (15 + 20) API connections + worker + migrate must stay below `MYSQL_MAX_CONNECTIONS`
  (300 in the base file).

Updating an HA stack: `up -d --build` runs `migrate` first, then recreates the replicas.
Compose recreates them together, not one by one; for uninterrupted exams use Kubernetes
rolling updates (`maxUnavailable: 0`, readiness on `/api/v1/ready`, `terminationGracePeriodSeconds`
>= 30 so in-flight autosaves finish) and backward-compatible migrations.

## Limits that decide how many students fit

Measured on 2026-12-22 on the DEV stack with 1000 simulated students (login, identity photo,
WebSocket, heartbeat every 10 s, autosave every 15-45 s, events, face checks, clips from 10 % of
the students, submit) and 3 teacher monitors. DEV limits: 1 CPU per API replica, 0.5 CPU for MySQL.

| Setup | Result |
|-------|--------|
| 1 API process, 1024 open files, gateway 128M | 502 errors from about 600 students; up to 46 % of requests failed on the way to 1000 |
| 1 API process, 16384 open files, gateway 128M | the kernel killed the nginx workers at about 850 students, every WebSocket dropped |
| 1 API process, 2 CPU, 16384 open files, gateway 512M | no 502, but replies took 2-5 s while the last 150 students entered (2 per second) |
| 3 API replicas, 16384 open files, gateway 512M | all 1000 entered (3 per second) and submitted; no 5xx or timeouts; heartbeat p95 262 ms during entry and 91 ms afterwards |

- **Open files.** A student keeps one WebSocket open, so one API process needs one descriptor per
  student plus those for requests, MySQL and Redis. `compose.yml` sets `nofile` to 16384 for `api`.
- **Gateway memory.** `WEB_MEMORY_LIMIT` is 512M by default. An `.env` created earlier still has
  `128M` and overrides the default: change it by hand before a large exam.
- **Gateway connections.** nginx allows 1024 connections per worker process and starts one worker
  per host CPU; a student needs about three (browser, WebSocket, WebSocket to the API). A 2-CPU host
  therefore stops at about 700 students even with free memory (calculated, not measured).
- **API replicas.** One uvicorn process uses about one CPU. Sign-in and the identity photo are the
  expensive steps, so entry needs replicas, not the exam itself: 1000 students in progress took
  about 1.5 CPU in total. Use `compose.ha.yml` above roughly 300 students.
- **Next limit.** MySQL used 0.4 CPU at 1000 students; give it at least 1 CPU.
- `FACE_ANALYSIS_CONCURRENCY` applies per replica. When it is saturated, repeat face checks get 429
  and the browser retries; admission photos wait in the queue.

Not covered: Live View, real cameras and the first download of the browser models (about 76 MB per
student).

## What production needs

| Concern | Compose pilot | Production requirement |
|---------|---------------|------------------------|
| API | 3 replicas on one host | Kubernetes Deployment with HPA (CPU/RPS), PodDisruptionBudget, liveness on `/api/v1/health`, readiness on `/api/v1/ready` (note: it includes MinIO - if answers must keep flowing while object storage is down, use `/api/v1/health` for readiness and alert on `proctoring_dependency_up`), rolling updates |
| Migrations | one-shot `migrate` service | Job/init step before the rollout, `alembic check` in CI (already configured, non-blocking until models are aligned) |
| Worker | one replica | one replica (or leader election) as a Deployment with restart; alerts on exit |
| MySQL | single container, binlog for PITR | managed MySQL 8.4 or InnoDB Cluster/replica set with automated backups and PITR, `max_connections` sized for replicas x pool, slow-query monitoring |
| Redis | single container, AOF, password | Redis Sentinel/managed Redis with TLS; rate limits and Pub/Sub tolerate failover, refresh-token families must not be evicted (`noeviction`) |
| MinIO | single container built from source, private, bucket-scoped app account; browsers download through `/api/v1/media/<token>` | distributed MinIO (>= 4 nodes, erasure coding, SSE) or external S3-compatible storage with replication to a second site; lifecycle aligned with `EVIDENCE_RETENTION_DAYS` |
| Ingress/TLS | TLS in the web gateway (443/8443, HTTP/2, HSTS) | ingress with TLS 1.2+/1.3, HSTS, WebSocket support, body size >= 50 MB, `X-Forwarded-For` overwritten, trusted-proxy list |
| Observability | profile `monitoring`: Prometheus, Alertmanager, Grafana (6 dashboards), node-exporter; JSON logs with correlation id | the same metrics/rules in a cluster Prometheus, Loki for logs, OpenTelemetry traces |

## Load testing (`tests/load/k6-proctoring.js`)

The k6 scenario follows `docs/api/contracts.md`: login (refresh cookie in the k6 cookie jar),
`GET /me/assignments`, `POST /sessions` (or resume `active_session`), consent → system check
(consent keeps the session `CREATED`; the system check moves it on) → identity check when required
→ start, then heartbeats with the sensor snapshot (10 s), versioned autosaves with idempotency keys
in the contract answer formats, event batches with monotonic `sequence_number` (409
`EVENT_SEQUENCE_CONFLICT` realigns), periodic `sync-state`, and `submit`. A readiness scenario polls
`/ready` and `/health`.

Thresholds (ТЗ targets) - and none of them passes on empty data: REST p95 < 500 ms, autosave p95
< 800 ms, readiness p95 < 500 ms, HTTP failures < 1 %, application failures < 1 %, `checks` > 99 %,
`sessions_started` count > 0, `http_reqs{kind:autosave}` count > 0.

Profiles: `pilot` 500 VUs, `medium` 1 000, `medium_high` 5 000, `large` 10 000 (one VU = one student
account). Test data for a **test stack** (never production) with `tests/load/seed.py`, e.g.:

```sh
export LOAD_STUDENT_PASSWORD=$(openssl rand -hex 16)
dc exec -T -e LOAD_STUDENT_PASSWORD api python - load 505 < tests/load/seed.py   # VUS + READINESS_VUS accounts
SSL_CERT_FILE=infra/tls/certs/ca.crt k6 run -e PROFILE=pilot -e DURATION=5m \
  -e STUDENT_EMAIL='load-{vu}@example.edu' -e STUDENT_PASSWORD="$LOAD_STUDENT_PASSWORD" \
  -e BASE_URL=https://exam.example.edu/api/v1 tests/load/k6-proctoring.js
```

Rate limits and generator IPs: sign-ins are limited per account (`LOGIN_RATE_LIMIT_PER_MINUTE`,
10, all attempts) and per client IP for **failed** attempts only (`LOGIN_IP_RATE_LIMIT_PER_MINUTE`,
120); upload/event/autosave/admin limits are keyed by user or session. One k6 host with valid
credentials is therefore not throttled by its single IP. Several generators are still needed when
one host cannot produce the load (CPU/network) or to spread TLS handshakes: give them disjoint
account ranges (`STUDENT_OFFSET=0` on the first, `STUDENT_OFFSET=<VUS of the first>` on the second,
…). For real exams the IP limit matters when a whole lab behind NAT mistypes passwords - size it
accordingly. The script honours `Retry-After`, but a throttled ramp-up invalidates latency numbers.

Smoke on the test host (2026-09-29, stack `proctoring-f4`, TLS gateway, 20 exam VUs + 1 readiness
VU, 60 s hold, k6 v2.3.0 with the dev CA via `SSL_CERT_FILE`): 40 sessions started and submitted,
120 autosaves, 863 requests, 0 % HTTP failures, 0 % application failures, REST p95 21 ms, autosave
p95 22 ms, readiness p95 6.5 ms - all thresholds green. This validates the script and the stack
wiring only; acceptance for ТЗ §24 needs the `pilot`…`large` profiles on production-like hardware.

`HYBRID_IDENTITY` (`seed.py load-hybrid`, `MFA_SECRET`, `PROBE_IMAGE`, `SUBMIT_TOGETHER=1`), restarts of
Redis and MySQL under load and the recovery drill run on the closed stand:
[load-and-recovery.md](load-and-recovery.md).

CI (`load-test-smoke`) validates the script with `k6 inspect` on every run; on `workflow_dispatch`
it starts the full TLS stack, seeds 6 students and runs a 5-VU exam smoke.
