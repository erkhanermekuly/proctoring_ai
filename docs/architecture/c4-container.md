# C4 — уровень 2: контейнеры

Контейнеры платформы (§6, §6.1, §17, §24) и их взаимодействия. Порты пилотного стека — ADR-016; масштабирование — [scaling.md](scaling.md).

```mermaid
flowchart TB
    classDef person fill:#08427b,color:#fff,stroke:#052e56
    classDef cont fill:#1168bd,color:#fff,stroke:#0b4884
    classDef store fill:#2e7d32,color:#fff,stroke:#1b5e20
    classDef ext fill:#999,color:#fff,stroke:#666

    Student([Студент]):::person
    Staff([Преподаватель · Проктор · Админ · Комиссия]):::person

    subgraph Browser["Устройство студента"]
        Web["Web SPA\nReact 18 · TypeScript · Vite\napps/web · packages/ui"]:::cont
        ClientAI["Client AI package\nWeb Workers · MediaPipe · ONNX Runtime Web\nWebGPU → WASM/CPU\npackages/client-ai"]:::cont
        LocalRE["Local Risk Engine (TS)\npackages/risk-engine/src"]:::cont
        IDB[("IndexedDB\nответы · очередь событий ·\nочередь evidence · ring buffer")]:::store
        Web --> ClientAI --> LocalRE
        Web <--> IDB
        LocalRE --> IDB
    end

    subgraph Edge["Периметр"]
        GW["Nginx / API Gateway\nTLS 1.2+ · HSTS · CSP · маршрутизация\n:8088 TLS · :8080 plain (пилот)"]:::cont
    end

    subgraph Backend["Backend (stateless, N реплик)"]
        API["API\nFastAPI · Python 3.12 · uvicorn\napps/api — REST /api/v1 · WS /api/v1/ws"]:::cont
        Worker["Worker\nCelery + Beat\napps/worker — очереди celery · media · sync · notifications · risk"]:::cont
        Models["Model assets\n/models/{code}/{version} (статика)"]:::cont
    end

    subgraph Data["Данные"]
        MySQL[("MySQL 8\n43 таблицы · UTC DATETIME(6)\nMIGRATION_DATABASE_URL для DDL")]:::store
        Redis[("Redis\n/0 pub/sub · rate limit · idempotency\n/1 broker · /2 results")]:::store
        MinIO[("MinIO (S3)\nevidence · exports · temp · avatars\nSSE AES256 · lifecycle · Object Lock")]:::store
    end

    subgraph Obs["Observability"]
        Prom["Prometheus"]:::ext
        Graf["Grafana"]:::ext
        Loki["Loki"]:::ext
        Otel["OTel Collector"]:::ext
    end

    Ext["Platonus · LMS · LDAP · OIDC/SAML · SMTP · SMS"]:::ext

    Student --> Web
    Staff -- "HTTPS / WSS" --> GW
    Web -- "HTTPS JSON (autosave, events batch, heartbeat)\nWSS (session channel)" --> GW
    Web -- "presigned PUT/GET (S3 SigV4)" --> GW
    Web -- "GET /models/*" --> GW
    GW --> API
    GW --> Models
    GW -- "/s3/ или MINIO_PUBLIC_ENDPOINT" --> MinIO
    API -- "SQLAlchemy async (aiomysql)" --> MySQL
    API -- "redis.asyncio" --> Redis
    API -- "boto3 (presign, head, put)" --> MinIO
    Worker -- "SQLAlchemy sync (pymysql)" --> MySQL
    Worker -- "Celery broker · publish_event_sync" --> Redis
    Worker -- "verify sha256 · retention delete" --> MinIO
    Worker <--> Ext
    API <--> Ext
    API -. "GET /metrics" .-> Prom
    Worker -. "celery_queue_depth (через API poller)" .-> Prom
    API -. "OTLP gRPC (OTEL_ENABLED)" .-> Otel
    API -. "stdout JSON + correlation_id" .-> Loki
    Prom --> Graf
    Loki --> Graf
```

## Описание контейнеров

| Контейнер | Технологии | Ответственность | Ключевые файлы |
|---|---|---|---|
| **Web SPA** | React 18, TypeScript, Vite; i18n ru/kk/en; WCAG 2.1 AA | Экзамен с autosave в IndexedDB и на сервер, system check, consent, идентификация, статусы сенсоров, консоли преподавателя/проктора/админа/комиссии | `apps/web/src`, `apps/web/src/shared/api/{client,ws}.ts` |
| **Client AI** | Web Workers, MediaPipe Tasks Vision, ONNX Runtime Web, WebAudio | Детекторы §13, адаптивный FPS 2–10, выбор backend, формирование `ClientProctoringEvent` | `packages/client-ai`, реестр `ai_models`/`ai_model_versions` |
| **Local Risk Engine** | TypeScript-порт `risk_engine` | Локальный risk score → `evidence_trigger`, объединение соседних событий, управление ring buffer | `packages/risk-engine/src`, `profiles.json`, `vectors.json` |
| **Gateway** | Nginx (пилот) / Ingress | TLS-терминация, HSTS, маршрутизация `/`, `/api/v1`, `/api/v1/ws`, `/models`, `/s3` (опц.), защита MinIO от прямого доступа | `infra/docker`, `infra/helm` |
| **API** | FastAPI, Pydantic, SQLAlchemy 2 async | REST `/api/v1/*` (23 роутера), WebSocket hub, RBAC, аудит, rate limiting, идемпотентность, метрики | `apps/api/app/{main,api,ws,services,core,models,schemas}` |
| **Worker** | Celery 5 (+Beat) | retention (02:30 UTC), offline/deadline watchdog (15/30 с), верификация загрузок (60 с), уведомления (20 с), синхронизации (5 мин), пересчёт риска | `apps/worker/worker/{celery_app,db,tasks/*}.py` |
| **Model assets** | статические файлы | Артефакты моделей по версиям (`artifact_url=/models/{code}/{version}`), SHA-256 в `ai_model_versions` | `VITE_MODELS_BASE_URL=/models` |
| **MySQL 8** | InnoDB | Транзакционные данные и метаданные (§20); binlog/PITR (§26) | `db/migrations`, [data-dictionary.md](data-dictionary.md) |
| **Redis** | 7.x | Pub/Sub WS, rate limit, idempotency cache, Celery broker/results | `app/core/{redis,ratelimit,idempotency}.py`, `ws/hub.py` |
| **MinIO** | S3 API | Бинарные evidence и экспорт; presigned URL; SSE; lifecycle; Object Lock (опц.) | `app/core/storage.py` |
| **Observability** | Prometheus, Grafana, Loki, OTel | Метрики §25, дашборды, логи с `correlation_id`, трассировка | `app/core/{metrics,logging,otel,middleware}.py` |

## Потоки данных между контейнерами

| Поток | Протокол / формат | Особенности |
|---|---|---|
| Autosave ответов | `PATCH /sessions/{id}/answers`, JSON, `Idempotency-Key`/`idempotency_key` | ревизии с client/server timestamp; p95 ≤ 800 мс (§24) |
| Пакетный ingestion событий | `POST /sessions/{id}/events`, `EventBatchIn` ≤ 500 событий | `client_event_id` + `seq`; ответ `acked_event_seq`, `client_offset_ms`, `risk` |
| Heartbeat | WS `heartbeat` или `POST /sessions/{id}/heartbeat`, каждые ~10 с | offline после 30 с без heartbeat → `TEMP_OFFLINE` (watchdog) |
| Realtime | WSS конверт `{type, ts, correlation_id, session_id, exam_id, data}` | fan-out через Redis `ws:session/ws:exam/ws:org` (ADR-012) |
| Evidence | `POST /media/presign` → presigned `PUT` → `POST /media/{id}/complete` → worker verify | без прямого доступа к MinIO; SSE; `sha256_verified` (ADR-017) |
| Загрузка моделей | `GET /models/{code}/{version}/…` | версии фиксируются в `exam_sessions.model_versions` |
| Интеграции | адаптеры в worker (очередь `sync`) и API (SSO callbacks) | ADR-008 |
| Метрики/логи | `/metrics` (Prometheus text), stdout JSON, OTLP | без PII и токенов (`scrub`) |

## Сетевые границы и безопасность

- Снаружи доступен только Gateway (пилот: `:8088` по TLS, `:8080` без TLS); MySQL/Redis/MinIO — только внутри сети compose/кластера (ADR-016).
- Между Web и API: JWT Bearer (15 мин) + refresh cookie `HttpOnly/Secure/SameSite=Strict` на `/api/v1/auth` (ADR-011).
- Заголовки безопасности (`SecurityHeadersMiddleware`): CSP с `wasm-unsafe-eval` и `worker-src blob:` для клиентского AI, `frame-ancestors 'none'`, HSTS в production, `X-Content-Type-Options: nosniff`, `Permissions-Policy: camera=(self), microphone=(self), display-capture=(self)`.
- Учётные записи БД разделены: runtime (`DATABASE_URL`) без DDL; миграции — `MIGRATION_DATABASE_URL`.
