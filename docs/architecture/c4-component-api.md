# C4 — уровень 3: компоненты контейнера API (`apps/api`)

Внутренняя структура FastAPI-приложения. Правила для всех компонентов — [backend-conventions.md](backend-conventions.md).

```mermaid
flowchart TB
    classDef comp fill:#1168bd,color:#fff,stroke:#0b4884
    classDef core fill:#5c6bc0,color:#fff,stroke:#3949ab
    classDef pkg fill:#00897b,color:#fff,stroke:#00695c
    classDef store fill:#2e7d32,color:#fff,stroke:#1b5e20

    subgraph App["app/main.py — create_app()"]
        MW["Middleware\nSecurityHeaders · CorrelationId · CORS\ncore/middleware.py"]:::core
        ERR["Error handlers\n{error:{code,message,details}, correlation_id}\ncore/errors.py"]:::core
        subgraph Routers["app/api/v1 — api_router (prefix /api/v1)"]
            R_auth["auth.py\n/auth/*"]:::comp
            R_users["users.py · organizations.py"]:::comp
            R_exam["courses.py · questions.py · exams.py"]:::comp
            R_sess["sessions.py\n/sessions/* (answers, heartbeat, events, incidents)"]:::comp
            R_ident["identity.py"]:::comp
            R_media["media.py\n/media/presign · complete · download"]:::comp
            R_proc["proctor.py\n/proctor/live · message · terminate"]:::comp
            R_inc["incidents.py\n/incidents/{id}/review · escalate"]:::comp
            R_risk["risk.py\n/risk/* (explain, timeline, preview)"]:::comp
            R_rep["reports.py · appeals.py · notifications.py"]:::comp
            R_adm["ai.py · policies.py · integrations.py · admin.py ·\naudit.py · monitoring.py · localization.py"]:::comp
            R_health["health.py\n/health · /ready · /time"]:::comp
        end
        subgraph WS["app/ws"]
            WSR["routes.py\n/ws/sessions/{id} · /ws/proctor"]:::comp
            HUB["hub.py — WsHub\nlocal sockets + Redis PSUBSCRIBE ws:*"]:::comp
            PUB["publish.py\npublish_event / publish_event_sync"]:::comp
        end
        subgraph Deps["app/api/deps.py"]
            CU["CurrentUser · get_current_user\nrequire(Perm) · MFA_PROTECTED · ensure_same_org"]:::core
        end
        subgraph Services["app/services — бизнес-логика"]
            S_auth["auth.py\nlogin · refresh rotation · MFA · logout"]:::comp
            S_rt["session_runtime.py\nheartbeat · sensor status · TEMP_OFFLINE"]:::comp
            S_rand["randomization.py\nsnapshot вопросов (seed = session.id)"]:::comp
            S_dom["sessions · risk · media · incidents · …\n(домены, реализуемые параллельно)"]:::comp
        end
        subgraph Core["app/core — инфраструктура"]
            C_cfg["config.py (Settings)"]:::core
            C_db["db.py\nasync engine · Base · IdMixin · UTCDateTime"]:::core
            C_sec["security.py\nArgon2id · JWT · TOTP"]:::core
            C_rbac["rbac.py\nRoleCode · Perm · ROLE_PERMISSIONS"]:::core
            C_audit["audit.py\nwrite_audit · verify_chain"]:::core
            C_states["states.py\nassert_transition · event_catalog"]:::core
            C_idem["idempotency.py"]:::core
            C_rl["ratelimit.py"]:::core
            C_stor["storage.py\nMinIO presign · object_key"]:::core
            C_met["metrics.py · logging.py · otel.py · time.py"]:::core
            C_redis["redis.py"]:::core
        end
        SCH["app/schemas — Pydantic\nauth · events · incidents · media · proctor · risk · appeals · common"]:::comp
        MOD["app/models — SQLAlchemy\nauth · exam · proctoring · admin (43 таблицы)"]:::comp
        BOOT["bootstrap.py\nRBAC · организация · admin · политики · AI-профили/модели · retention · demo"]:::comp
    end

    RE["packages/risk-engine (python)\nRiskEngine · load_profile · profile_from_dict"]:::pkg
    CTR["packages/contracts\nevents.json · states.json"]:::pkg
    INT["services/integrations · services/reporting"]:::pkg
    MySQL[("MySQL")]:::store
    Redis[("Redis")]:::store
    MinIO[("MinIO")]:::store

    MW --> Routers
    Routers --> Deps --> Services
    Routers --> SCH
    Services --> MOD --> C_db --> MySQL
    Services --> C_audit --> MOD
    Services --> C_states --> CTR
    Services --> PUB --> HUB --> Redis
    WSR --> HUB
    WSR --> S_rt
    S_auth --> C_sec
    Deps --> C_rbac
    Deps --> C_sec
    Routers --> C_rl --> Redis
    Routers --> C_idem --> Redis
    S_dom --> RE --> CTR
    S_dom --> C_stor --> MinIO
    S_dom --> INT
    BOOT --> MOD
    BOOT --> RE
    C_met -.-> MW
```

## Компоненты и их контракты

### Слой HTTP

| Компонент | Файл | Назначение |
|---|---|---|
| `create_app` / `lifespan` | `app/main.py` | сборка приложения, middleware, роутеры (`/api/v1`), `/metrics`, запуск WS-hub и poller'а метрик, OTel |
| `SecurityHeadersMiddleware` | `app/core/middleware.py` | CSP, HSTS (prod), `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`, COOP, `Cache-Control: no-store` |
| `CorrelationIdMiddleware` | `app/core/middleware.py` | `X-Correlation-Id` (из `x-correlation-id`/`x-request-id` или uuid), `api_latency`, `http_requests_total`, `http_5xx_total`, лог медленных запросов > 1 с |
| `install_error_handlers` | `app/core/errors.py` | единый формат ошибок; `AppError` → `NotFound(404)`, `Forbidden(403)`, `Unauthorized(401)`, `Conflict(409)`, `InvalidTransition(409)`, `RateLimited(429)`, `ValidationFailed(422)` |
| `api_router` | `app/api/v1/router.py` | подключает 23 роутера; порядок фиксирован, `router.py` не меняется доменами |

### Аутентификация и авторизация

| Компонент | Контракт |
|---|---|
| `get_current_user(request, bearer, db) → CurrentUser` | декодирует access JWT, загружает пользователя с ролями, сверяет `org`, наполняет `permissions` из `ROLE_PERMISSIONS`, `ip`/`user_agent`/`token_jti` |
| `require(*perms, any_of=False)` | зависимость: проверка permissions + MFA для `MFA_PROTECTED` у админ-ролей → 403 `forbidden` / `mfa_required` |
| `require_roles(*roles)` | проверка по ролям (редко; предпочтительны permissions) |
| `ensure_same_org(user, organization_id)` | защита от кросс-tenant доступа (`cross_tenant`), исключение — `super_admin` |
| `services/auth.py` | `login`, `issue_tokens`, `verify_mfa_login`, `refresh`, `logout`, `change_password` |

### Доменные сервисы (контракты между командами, см. conventions)

| Сервис | Экспортирует |
|---|---|
| `services/sessions` (Exam Core) | `get_session_for_user(db, session_id, user)`, `submit_session(db, session, *, actor_id, reason, auto=False)`, `terminate_session(db, session, *, actor_id, reason)` |
| `services/session_runtime` (реализован) | `process_heartbeat(db, session, *, seq, last_event_seq, client_time)`, `update_sensor_status(db, session, data)` |
| `services/risk` (Proctoring) | `ingest_events(...)`, `recompute_session_risk(db, session_id) → SessionRisk` |
| `services/media` (Proctoring) | `presign_upload`, `complete_upload`, `presign_download` (аудит), `apply_retention` |
| `services/randomization` (реализован) | `build_snapshot(exam, session_id) → (question_order, option_orders)` |

### Инфраструктурные компоненты `app/core`

| Компонент | Ключевые функции | Внешние зависимости |
|---|---|---|
| `config.Settings` | 12-factor настройки, `.env`; `api_prefix`, TTL токенов, лимиты, heartbeat/offline/time-sync интервалы | env / Vault |
| `db` | `make_engine` (MySQL pool 10+20, SQLite StaticPool), `get_db` (commit/rollback), `Base` с `type_annotation_map` (dict→JSON, datetime→UTCDateTime), `IdMixin`, `TimestampMixin` | MySQL |
| `security` | Argon2id, JWT HS256 (`access`/`mfa`/`ws` типы), refresh token + SHA-256, TOTP, recovery codes | — |
| `rbac` | `RoleCode`, `Perm`, `ROLE_PERMISSIONS`, `ROLE_TITLES` (ru/kk/en), `ADMIN_ROLES` | — |
| `audit` | `write_audit` (hash-chain per org), `verify_chain` | MySQL |
| `states` | enum'ы статусов, `states_document()`, `event_catalog()`, `event_index()`, `is_technical_event`, `can_transition`, `assert_transition` | `packages/contracts` |
| `idempotency` | `get_cached(scope, key)`, `store(scope, key, value)` TTL 24 ч | Redis / память |
| `ratelimit` | `check_rate_limit(bucket, key)` fixed window; bucket'ы `auth, upload, events, admin, default` | Redis / память |
| `storage` | `object_key`, `Storage.presign_put/presign_get/head/get_bytes/put_bytes/delete/bucket_usage/healthy/ensure_buckets` | MinIO (boto3, thread pool) |
| `metrics` | все Prometheus-метрики §25 (см. [observability.md](observability.md)) | Prometheus |
| `logging` | structlog JSON, `correlation_id_var`, `scrub` (пароли/токены/JWT/email) | Loki |
| `otel` | `setup_otel(app)` при `OTEL_ENABLED` | OTel Collector |
| `time` | `utcnow`, `iso`, `epoch`, `from_epoch` | — |
| `redis` | `get_redis()` (None в тестах), `redis_ping`, `close_redis` | Redis |

### WebSocket

| Компонент | Назначение |
|---|---|
| `ws/routes.py` | `session_socket` (владелец/наблюдатель), `proctor_socket` (по `exam_id` или организации); auth первым сообщением, `ping`, `time.request`, `heartbeat`, `sensor.status`; коды 4401/4403/4404/1011 |
| `ws/hub.py` | `WsHub`: `start/stop` (Redis `PSUBSCRIBE ws:*`), `join/leave` (метрика `ws_connections{channel}`), `publish` (Redis или локально), `_deliver`, `send`; `envelope()` |
| `ws/publish.py` | `publish_event(type, data, session_id, exam_id, organization_id)` — единая точка для сервисов; `publish_event_sync` — для Celery |

### Данные и bootstrap

- `app/models/*` — 43 таблицы (см. [er-diagram.md](er-diagram.md)); модели заморожены для доменных команд (conventions).
- `app/schemas/*` — Pydantic-контракты; `common.Page/PageParams/OkResponse/ServerTime`.
- `app/bootstrap.py` — идемпотентный bootstrap: `ensure_rbac`, `ensure_organization`, `ensure_ai_profiles` (из `profiles.json`), `ensure_policies` (4 шаблона по режимам), `ensure_ai_models` (5 моделей), `ensure_retention`, `seed_demo` (только не production).
- `app/tools/export_openapi.py` — экспорт `docs/api/openapi.json` (`make openapi`).
