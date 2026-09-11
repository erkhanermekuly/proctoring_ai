# Масштабирование (ТЗ §24, §17, §26, §28)

## Профили нагрузки

| Профиль | Нагрузка | Архитектура (ТЗ) | Конкретика для платформы |
|---|---|---|---|
| **Pilot** | до 500 concurrent | 1–2 API, MySQL, Redis, MinIO | Docker Compose (`make up`), 1–2 реплики `api` за Nginx, 1 `worker` (concurrency 2, все очереди), single-node MinIO, MySQL без реплики; порты ADR-016 |
| **Medium** | 1 000–3 000 | 3–5 stateless API, WS-реплики, Redis HA, MySQL replica, distributed MinIO | Kubernetes/Helm: Deployment `api` ×3–5 (HPA по CPU/`active_exam_sessions`), отдельный Deployment `api-ws` для WebSocket (тот же образ, ingress по пути `/api/v1/ws`), Redis Sentinel/Cluster, MySQL primary + read replica (отчёты), MinIO distributed (4+ узла, erasure coding), worker'ы по очередям |
| **Large** | 10 000+ | Kubernetes, HPA, dedicated realtime tier, queues, DB tuning/partitioning | выделенный realtime-tier (WS-подсистема с шардированием каналов по `exam_id`), партиционирование `proctoring_events`/`risk_snapshots` по дате/организации, очереди `risk`/`media` с автоскейлом по `celery_queue_depth`, ProxySQL/пул соединений, MinIO с репликацией в другой fault domain |

## Что делает масштабирование возможным

| Механизм | Реализация | ADR |
|---|---|---|
| Stateless API | нет состояния в процессе; JWT; всё общее — в MySQL/Redis | ADR-006, ADR-011 |
| Fan-out WebSocket | Redis Pub/Sub `ws:session/ws:exam/ws:org`; каждая реплика доставляет своим сокетам; без sticky sessions | ADR-012 |
| Пакетный ingestion | `POST /sessions/{id}/events` до 500 событий за запрос; рекомендуемый батч клиента — 2–5 с | ADR-009 |
| WS без сырых inference-данных | только события/статусы/агрегаты риска (§24) | ADR-001, ADR-012 |
| Фоновая обработка | Celery очереди `celery, media, sync, notifications, risk`, `acks_late`, `prefetch=1` | ADR-006 |
| Presigned upload | клипы идут напрямую в MinIO, минуя API | ADR-017 |
| Идемпотентность | безопасные retry клиента при потере сети без дублирования | ADR-009 |
| Локальный AI | сервер не масштабируется по видеокадрам | ADR-001 |

## Целевые показатели (§24) и как они измеряются

| Показатель | Цель | Метрика / способ |
|---|---|---|
| REST p95 | ≤ 500 мс при штатной нагрузке | `api_latency_seconds{route}` histogram → `histogram_quantile(0.95, …)`; gauge `api_latency_p95` |
| Autosave answer p95 | ≤ 800 мс в целевом регионе | `autosave_latency_seconds` histogram (buckets 0.05…2 с) |
| Event ingestion | пакетный | `events_per_second`, `proctoring_events_total{event_type,source}` |
| WebSocket | без сырых данных каждого кадра | размер сообщений ограничен конвертом; `ws_connections{channel}` |
| Очереди | нет неконтролируемого роста при 1 000+ сессий (§29) | `celery_queue_depth{queue}` |
| Потеря ответов | 0 | k6-сценарий сверяет `answer_revisions` с отправленными `idempotency_key` |

## Нагрузочное тестирование (k6, §24, §29)

Сценарии `tests/load/k6/` для 500, 1 000, 5 000, 10 000 виртуальных пользователей (`make k6` — 500 против `http://localhost:8080`). Профиль виртуального студента:

1. `POST /auth/login` → `POST /sessions` → system check → старт.
2. Каждые 5–15 с — `PATCH /sessions/{id}/answers` (1–3 ревизии).
3. Каждые 10 с — heartbeat; каждые 3–5 с — батч из 1–10 событий (10 % high severity).
4. 5 % сессий — presign + PUT клипа 2 МБ + complete.
5. 2 % — разрыв сети на 20–60 с (без heartbeat) и синхронизация очереди.
6. Проктор-VU на каждые 50 студентов: `GET /proctor/live`, WS `/ws/proctor?exam_id`.

Критерии: p95 в целях выше, `http_5xx_rate` < 0.1 %, `evidence_upload_failures` ≈ 0, `celery_queue_depth` стабилизируется, 0 потерянных ревизий.

## Узкие места и меры

| Узкое место | Симптом | Мера |
|---|---|---|
| MySQL: вставки `proctoring_events` с UUID-ключами | рост latency ingestion, lock contention | составные индексы `(session_id, started_at)`; партиционирование по месяцу/организации (Large); UUIDv7 (новый ADR); батч-инсерты |
| Пересчёт риска на каждый батч | CPU API | инкрементальный `evaluate` с `previous_smoothed`, вынос в очередь `risk` при `events_per_second` выше порога; окно `window_seconds` ограничивает объём событий |
| Redis Pub/Sub `PSUBSCRIBE ws:*` | каждая реплика получает все сообщения | Medium: приемлемо (десятки сообщений/с на экзамен); Large: шардирование каналов по `exam_id` между WS-подами, Redis Cluster |
| Audit hash-chain | сериализация записей организации | запись в транзакции запроса; per-org lock; батчирование (ADR-010) |
| MinIO single node | I/O при массовой загрузке клипов | distributed MinIO, erasure coding, отдельный fault domain для реплики (§26) |
| Long-lived WS-соединения при деплое | разрыв активных экзаменов | rolling update с `preStop`-задержкой, клиент переподключается с backoff и `time.request`; ответы не теряются (IndexedDB) |
| Celery worker | рост `celery_queue_depth{media}` | HPA worker по глубине очереди (KEDA/Prometheus adapter); отдельные Deployment на очередь |
| Пул соединений MySQL | `mysql_connections{checked_out}` = size+overflow | `DB_POOL_SIZE`/`DB_MAX_OVERFLOW` под число реплик; ProxySQL |

## Развёртывание без разрыва экзаменов (§26)

- Readiness `/api/v1/ready` (MySQL + Redis) гейтит трафик; liveness `/api/v1/health`.
- Immutable-образы с тегом версии; миграции Alembic — backward-compatible (expand/contract), выполняются job'ом до rolling update.
- Клиенты переживают смену пода: JWT stateless, refresh cookie, WS-reconnect с backoff, IndexedDB-очереди.
- Blue-green для major-обновлений: обе версии совместимы по контрактам `events.json`/`states.json` (semver).

## Отказоустойчивость (§28: 99.9 %, RPO ≤ 15 мин, RTO ≤ 2 ч)

- MySQL: primary + replica, binlog, PITR; регулярный restore test.
- Redis: Sentinel/Cluster; при недоступности API продолжает работать в деградированном режиме (локальный rate limit, локальный WS-hub, идемпотентность по уникальным ключам БД).
- MinIO: распределённый режим, репликация bucket'ов в отдельный fault domain, версии объектов.
- Worker: `task_acks_late` + `reject_on_worker_lost` — задачи не теряются при падении пода.
- Подробности — `docs/operations/deployment.md` и runbook.
