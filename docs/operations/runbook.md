# Operations runbook

Эксплуатационный справочник платформы (ТЗ §25, §26, §28, §31). Развёртывание описано в [deployment.md](deployment.md); резервное копирование и DR — в [backup-restore-dr.md](backup-restore-dr.md).

## 1. Компоненты и точки контроля

| Компонент | Health | Метрики | Логи |
|---|---|---|---|
| API (FastAPI) | `GET /api/v1/health`, `GET /api/v1/ready` (БД, Redis) | `:8000/metrics` (только внутри сети) | structlog JSON, `correlation_id` в каждой записи |
| Worker (Celery) | `celery -A worker.celery_app:celery_app inspect ping` | `celery_queue_depth{queue}` | JSON |
| WebSocket | `ws_connections{channel}` | `events_per_second`, `reconnect_rate` | — |
| MySQL 8 | `mysqladmin ping` | mysqld-exporter, `mysql_connections` | slow query log |
| Redis | `redis-cli ping` | redis-exporter, `redis_memory` | — |
| MinIO | `/minio/health/live` | `minio_capacity_used{bucket}` | — |
| Gateway (nginx) | `/healthz` | access log JSON | — |

## 2. Алерты и действия

| Алерт | Что означает | Первые действия |
|---|---|---|
| `APILatencyP95High` (>0.5 с 5 мин, ТЗ §24) | перегрузка API/БД | проверить `mysql_connections`, медленные запросы, масштабировать реплики API (Helm `api.replicas`), убедиться, что `autosave_latency` p95 ≤ 0.8 с |
| `HTTP5xxRateHigh` | ошибки приложения | логи API по `correlation_id`, откат последнего релиза (`helm rollback`) |
| `EvidenceUploadFailures` | MinIO недоступен / presign истекает | `mc admin info`, свободное место, `PRESIGN_UPLOAD_TTL_SECONDS`; клиент повторяет загрузку с backoff, данные не теряются |
| `CeleryQueueDepthHigh` | worker не справляется | добавить воркеров по очередям (`media`, `sync`, `risk`), проверить брокер Redis |
| `ActiveSessionsDropped` | резкое падение `active_exam_sessions` | проверить gateway/WebSocket, сеть; сессии переходят в TEMP_OFFLINE, ответы сохраняются локально (ТЗ §23) |
| `CameraLossRateHigh` / `ReconnectRateHigh` | массовые проблемы на стороне студентов | сообщить прокторам; потеря сети — техническое событие, не нарушение |
| `ClientAIFallbackRateHigh` | WebGPU недоступен у многих | допустимо (ADR-004); проверить доступность моделей в `/models/` |
| `MinIOCapacityHigh` | заканчивается хранилище | проверить retention (`GET /admin/retention`), запустить `worker.tasks.retention.apply_retention`, расширить диск |
| `TargetDown` | компонент недоступен | см. раздел 4 |

## 3. Плановые операции

- **Релиз**: `dev → staging → production` с approval (CI/CD); rolling update `maxUnavailable: 0`, `preStop` пауза — активные экзамены не прерываются (ТЗ §26). Перед релизом: миграции проверены на staging (`alembic upgrade head` + `downgrade`), `helm lint`.
- **Миграции БД**: выполняются job'ом `migrate` (pre-upgrade hook) под привилегированным `MIGRATION_DATABASE_URL`; runtime API использует ограниченного пользователя без DDL.
- **Retention**: ночная задача `apply_retention` (02:30 UTC) удаляет истёкшие evidence (кроме legal hold и подтверждённых инцидентов при `keep_confirmed_incidents`), события и уведомления по правилам `retention_rules`. Аудит не удаляется (ТЗ §28).
- **Ротация секретов**: `JWT_SECRET` (инвалидирует access-токены; refresh-токены остаются в БД), пароли MySQL/MinIO — через Vault/Secrets и перезапуск.
- **Restore test**: ежемесячно `infra/docker/backup/restore-test.sh` (ТЗ §26, §31).
- **Версии AI-моделей и политик**: активируются через `POST /ai/models/{id}/versions/{vid}/activate`, `POST /policies/{id}/set-default`; активные сессии продолжают работать по snapshot (ТЗ §22).

## 4. Инциденты эксплуатации

### API не отвечает
1. `curl /api/v1/ready` → если `database=false` — проверить MySQL; если `redis=false` — WebSocket работает в локальном режиме одной реплики, rate limiting — in-memory.
2. Логи `docker compose logs api` / `kubectl logs deploy/api`.
3. Перезапуск: `docker compose restart api` / `kubectl rollout restart deploy/api`.

### Потеря MySQL
1. Failover на реплику (профили Medium/Large) или восстановление из бэкапа + binlog до точки времени (`restore.sh --until`). Целевые RPO ≤ 15 мин, RTO ≤ 2 ч (ТЗ §28).
2. После восстановления — `alembic current` должен совпадать с версией релиза.
3. Незавершённые сессии: студенты продолжат после reconnect; ответы, не подтверждённые сервером, будут отправлены из IndexedDB с теми же idempotency key.

### Потеря Redis
- API продолжает работу (pub/sub → локальная доставка, rate limit → in-memory, идемпотентность → in-memory). Celery-задачи ставятся в очередь после восстановления; периодические проверки (`verify_pending_uploads`, watchdogs) догоняют состояние.

### Потеря MinIO
- Presign недоступен → клиент получает `upload_mode=backend_stream` или повторяет с backoff; evidence хранится в IndexedDB студента до 1 часа после завершения сессии. Восстановить из реплики/бэкапа (`mc mirror`).

### Утечка/подозрение на компрометацию учётной записи
1. `POST /users/{id}/deactivate`, `POST /auth/logout?everywhere=true` от имени пользователя (или отзыв refresh-семейства в БД).
2. Проверить `GET /audit?actor_id=…` и `GET /audit/verify` (целостность hash-chain).

## 5. Диагностика по correlation_id

Каждый ответ API содержит `X-Correlation-Id`; клиент показывает его в сообщениях об ошибках. Поиск в Loki: `{service="api"} |= "<id>"`.

## 6. Ёмкость

Профили ТЗ §24: Pilot (≤500 concurrent) — 1–2 API; Medium (1–3k) — 3–5 API, WS-реплики, Redis HA, MySQL replica, distributed MinIO; Large (10k+) — Kubernetes HPA, отдельный realtime tier (`api-ws`), партиционирование `proctoring_events`/`risk_snapshots` по датам. Нагрузочные сценарии: `tests/load/k6`.
