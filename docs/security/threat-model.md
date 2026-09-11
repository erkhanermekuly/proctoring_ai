# Модель угроз (STRIDE) — ТЗ §22, §28, §32

Методика: STRIDE по компонентам (см. [C4 контейнеры](../architecture/c4-container.md)); для каждой угрозы — реализованная мера со ссылкой на код/ТЗ и статус. Доверенные зоны: **устройство студента** (недоверенное), **периметр** (gateway), **backend** (API, worker), **данные** (MySQL, Redis, MinIO), **внешние системы** (адаптеры).

## Активы

| Актив | Ценность | Где |
|---|---|---|
| A1. Ответы и результаты экзаменов | целостность, доступность (§29: «без потери ответов») | MySQL `student_answers`, `answer_revisions`, `exam_sessions` |
| A2. Evidence-клипы и биометрия | конфиденциальность, целостность (доказательство), приватность | MinIO `evidence`, `media_files`, `identity_checks`, `users.reference_photo_media_id` |
| A3. События, инциденты, решения review | целостность, неотказуемость (§28) | `proctoring_events`, `incidents`, `incident_reviews`, `audit_logs` |
| A4. Учётные данные и токены | конфиденциальность | `users.password_hash/mfa_secret`, `refresh_tokens`, JWT в памяти клиента |
| A5. Банк вопросов и правильные ответы | конфиденциальность до/во время экзамена | `questions`, `answer_options.is_correct`, `question.config` |
| A6. Конфигурация и секреты | конфиденциальность | env/Vault, `integration_connections.secret_ref`, `system_settings.is_secret` |
| A7. Доступность платформы во время экзамена | 99.9 % (§28) | API, WS, Redis, MySQL, MinIO |
| A8. Персональные данные студентов/сотрудников | приватность, законодательство | MySQL, MinIO, логи |

## Диаграмма доверия

```mermaid
flowchart LR
    classDef untrusted fill:#ffebee,stroke:#c62828
    classDef edge fill:#fff8e1,stroke:#f9a825
    classDef trusted fill:#e8f5e9,stroke:#2e7d32
    classDef data fill:#e3f2fd,stroke:#1565c0
    subgraph U["Недоверенная зона"]
        B[Браузер студента / SPA / Client AI]:::untrusted
        St[Консоли сотрудников]:::untrusted
    end
    subgraph E["Периметр"]
        GW[Gateway TLS · HSTS · rate limit L7]:::edge
    end
    subgraph T["Backend"]
        API[API реплики]:::trusted
        WS[WS hub]:::trusted
        W[Celery worker]:::trusted
    end
    subgraph D["Данные"]
        DB[(MySQL)]:::data
        R[(Redis)]:::data
        M[(MinIO)]:::data
    end
    X[Platonus · LMS · LDAP · IdP · SMTP · SMS]:::untrusted
    B -- "TB1: HTTPS/WSS, JWT" --> GW --> API
    B -- "TB2: presigned S3 (через gateway)" --> M
    St --> GW
    API --> DB & R & M
    W --> DB & R & M
    W -- "TB3: адаптеры" --> X
    API -- "TB3" --> X
```

Границы доверия: TB1 — клиент ↔ API/WS; TB2 — клиент ↔ хранилище объектов; TB3 — платформа ↔ внешние системы; TB4 — API/worker ↔ данные (внутренняя сеть).

## STRIDE по компонентам

Статус: **Р** — реализовано в коде; **Ч** — частично / зависит от deployment; **П** — планируется в доменных сервисах.

### 1. Браузер студента (SPA + Client AI + IndexedDB)

| STRIDE | Угроза | Меры | Ссылки | Статус |
|---|---|---|---|---|
| S | Сдача экзамена другим лицом | face verification + liveness (passive/active challenge), периодическая проверка `identity_drift`, `IDENTITY_MISMATCH` high, `identity_checks` с `model_version/confidence/quality`; итог — human review | §12, `models/exam.py::IdentityCheck`, `policy.identity` | П (identity.py) / Р (модель, политика) |
| T | Подмена/подавление AI-событий, модификация SPA, DevTools | клиент недоверенный by design: серверный пересчёт риска по принятым событиям, temporal confirmation, технические события (`CAMERA_LOST`, `SCENE_QUALITY_LOW`) и `sensor.status` видны проктору, `client_event_id`/`seq` с `acked_event_seq` выявляют пропуски, версии моделей фиксируются (`model_versions`), human-in-the-loop; невозможность гарантировать lockdown в web-режиме признана (§14; SEB — будущая версия) | ADR-001, ADR-003, ADR-013, ADR-014, `schemas/events.py` | Р (архитектура) |
| T | Изменение ответов в IndexedDB до синхронизации | сервер — источник истины версий (`answer_revisions.server_timestamp`), после `is_final` изменения запрещены (`results:override` + аудит) | §11, `models/exam.py::StudentAnswer/AnswerRevision` | П (sessions.py) |
| R | «Я не отправлял ответ / событие» | ревизии с `idempotency_key`, `client_timestamp`, `server_timestamp`, IP/UA сессии; аудит | ADR-009, ADR-010 | Р |
| I | Утечка evidence/ответов с устройства | ring buffer зашифрован (AES-GCM, ключ в памяти вкладки), в IndexedDB только шифртекст; presigned URL TTL 900 с; ответы в IndexedDB удаляются после подтверждения | ADR-017, §16 | П (client-ai) |
| I | XSS → кража access/refresh | CSP `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; frame-ancestors 'none'`, refresh в HttpOnly cookie, access 15 мин, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff` | `core/middleware.py::CSP`, ADR-011 | Р |
| D | Закрытие вкладки/сбой устройства | autosave + IndexedDB, restore после reconnect, `offline_policy`, серверный дедлайн | §23, `services/session_runtime.py` | Р (runtime) / П |
| E | Студент вызывает API проктора/преподавателя | RBAC на backend (`require(Perm)`), владение объектами в сервисах, `ensure_same_org` | `api/deps.py`, `core/rbac.py` | Р |

### 2. Gateway / периметр (TB1)

| STRIDE | Угроза | Меры | Ссылки | Статус |
|---|---|---|---|---|
| S | MITM, downgrade TLS | TLS 1.2+/1.3 на gateway, HSTS `max-age=31536000; includeSubDomains` (production), `Secure` cookie | §22, `SecurityHeadersMiddleware` | Ч (TLS — deployment) |
| S | Подмена IP через `X-Forwarded-For` | XFF учитывается только от `trusted_proxies` (`127.0.0.1, ::1` по умолчанию) | `core/middleware.py::client_ip`, `config.trusted_proxies` | Р |
| T | Clickjacking, встраивание в чужой сайт | `X-Frame-Options: DENY`, CSP `frame-ancestors 'none'`, COOP `same-origin` | `core/middleware.py` | Р |
| D | Brute force / credential stuffing, флуд событиями/загрузками | rate limit fixed-window: `auth 10/60` (IP и email), `events 600/60`, `upload 60/60`, `admin 300/60`, `default 1200/60`; lockout 8 попыток/15 мин; L7-лимиты на gateway; таймаут auth WS 10 с | `core/ratelimit.py`, `services/auth.py`, `ws/routes.py` | Р / Ч (gateway) |
| I | Прямой доступ к MinIO/MySQL/Redis | сервисы не публикуются наружу; MinIO только через presigned URL и gateway; порты пилота ADR-016 | §21, ADR-016 | Ч (deployment) |

### 3. API (FastAPI)

| STRIDE | Угроза | Меры | Ссылки | Статус |
|---|---|---|---|---|
| S | Кража/подделка JWT | HS256 с секретом ≥ 32 байт из Vault/env, `iss`, `exp` 15 мин, тип токена (`access/mfa/ws`), пользователь перечитывается из БД (`is_active`, `org`) | `core/security.py`, `api/deps.py` | Р |
| S | Повторное использование украденного refresh | ротация, `family_id`, reuse detection → отзыв семейства + аудит `auth.refresh_reuse_detected` | `services/auth.py::refresh` | Р |
| S | Обход MFA администратора | `MFA_PROTECTED` → 403 `mfa_required` без `mfa=true`; MFA нельзя отключить админу; `mfa_token` 5 мин; recovery-коды хэшированы | `api/deps.py`, `api/v1/auth.py` | Р |
| S | Перечисление пользователей по времени ответа/тексту | одинаковый ответ `invalid_credentials`, фиктивная Argon2-проверка при отсутствии пользователя | `services/auth.py::login` | Р |
| T | CSRF на cookie-auth | cookie только на `/api/v1/auth`, `SameSite=Strict`, обязательный `X-Requested-With` при refresh по cookie; остальные запросы — Bearer | `api/v1/auth.py::_csrf_guard` | Р |
| T | Подмена `organization_id/user_id/role` в теле | сервер игнорирует их: только `CurrentUser` из БД; `ensure_same_org` | §4, conventions п.1 | Р |
| T | Недопустимые переходы состояний (например, ответы после COMPLETED) | `assert_transition` по `states.json`; `is_final` | `core/states.py` | Р |
| T | Инъекции (SQL/NoSQL/командные) | SQLAlchemy ORM с параметризацией, Pydantic-валидация схем, `ext` в presign — только alnum, `event_type` — по каталогу | `schemas/*.py` | Р |
| T | Mass assignment | Pydantic-схемы с явными полями; `model_config` без `extra=allow` | `schemas/*.py` | Р |
| R | Отказ от действий сотрудников | hash-chain audit (actor, action, old/new, IP/UA, correlation_id), append-only `incident_reviews` | ADR-010 | Р |
| I | Утечка через ошибки/логи | единый формат ошибок без stack trace, `scrub()` в логах и аудите, `/docs` выключен в production | `core/errors.py`, `core/logging.py`, `main.py` | Р |
| I | Утечка правильных ответов студенту | сериализация вопросов для сессии без `is_correct`/`config.answer` (ответственность `sessions.py`), `shuffle_options` | П (sessions.py) |
| I | IDOR по UUID | UUID неугадываемы; каждая выдача проверяет организацию и владение | ADR-009, ADR-018 | Р |
| D | Дорогие запросы (`/risk/preview` с 2 000 событий, экспорт) | лимиты в схемах (`max_length`), пагинация `page_size ≤ 500`, rate limit admin, тяжёлые задачи — в worker | `schemas/common.py`, `schemas/risk.py` | Р |
| E | Вертикальная эскалация через роли | роли только из `user_roles` (назначение — `roles:manage` 🔐 + аудит), `super_admin` только в SaaS | `core/rbac.py`, ADR-018 | Р |
| E | SSRF через интеграции/URL | `allowed_urls`, `artifact_url` — только конфигурация администратора; адаптеры с allow-list хостов | ADR-008 | П |

### 4. WebSocket

| STRIDE | Угроза | Меры | Ссылки | Статус |
|---|---|---|---|---|
| S | Подключение без токена / токен в URL в логах | auth первым сообщением, таймаут 10 с, коды 4401/4403/4404 | `ws/routes.py::_authenticate` | Р |
| I | Подписка на чужую сессию/экзамен | проверка владения (`session.user_id`), `proctor:live` + организация; `exam.organization_id` | `ws/routes.py` | Р |
| T | Ложный `sensor.status`/`heartbeat` наблюдателем | принимаются только от владельца (`is_owner`) | `ws/routes.py` | Р |
| D | Флуд сообщениями / висящие соединения | ping/pong, hub снимает мёртвые сокеты, лимит соединений на gateway; per-socket rate limit | `ws/hub.py` | Ч |
| I | Cross-origin WebSocket hijacking | проверка `Origin` на gateway/`CORS_ORIGINS`; токен обязателен (cookie для WS не используется) | `main.py::CORSMiddleware` | Ч (gateway) |

### 5. MySQL (TB4)

| STRIDE | Угроза | Меры | Статус |
|---|---|---|---|
| T | Правка аудита/решений DBA | hash-chain `verify_chain`; отдельная учётка runtime без DDL/DELETE на `audit_logs`; бэкапы с PITR | Р / Ч |
| I | Дамп БД | шифрование at-rest (диск/СУБД), пароли Argon2id, refresh — SHA-256, `mfa_secret` — рекомендуется шифрование колонки (Vault transit) | Ч |
| D | Исчерпание пула | `pool_size 10 + overflow 20`, `pool_pre_ping`, `pool_recycle 1800`, метрика `mysql_connections` | Р |

### 6. Redis

| STRIDE | Угроза | Меры | Статус |
|---|---|---|---|
| S/I | Несанкционированный доступ к pub/sub (чтение событий прокторинга) | Redis внутри сети, `requirepass`/ACL, TLS в K8s; в сообщениях нет evidence, только метаданные | Ч |
| T | Подмена кэша идемпотентности | ключи `idem:{scope}:{key}` привязаны к scope (пользователь/сессия); строгая идемпотентность — по уникальным ключам БД | Р |
| D | Недоступность Redis | деградация: локальные лимиты, локальный hub, БД-идемпотентность; Sentinel в Medium+ | Р |

### 7. MinIO (TB2)

| STRIDE | Угроза | Меры | Статус |
|---|---|---|---|
| S | Подделка presigned URL | SigV4 с секретом MinIO, TTL 900/120 с, ключ привязан к `object_key` и `Content-Type` | Р |
| T | Подмена клипа после загрузки | SHA-256 клиента + независимая проверка worker (`sha256_verified`), `legal_hold`/Object Lock, версии объектов | Р / Ч |
| I | Публичный bucket / listing | buckets приватные, доступ только по presigned URL, `MINIO_PUBLIC_ENDPOINT` через gateway | Ч |
| I | Утечка данных at-rest | SSE-S3 AES256 (`MINIO_SSE_ENABLED=true`), клиентское шифрование клипов | Р / Ч |
| D | Переполнение хранилища | retention, `minio_capacity_used`, `organizations.limits` | Р / П |

### 8. Celery worker

| STRIDE | Угроза | Меры | Статус |
|---|---|---|---|
| T | Отравленные задачи из брокера | только JSON-сериализация (`accept_content=["json"]`), брокер внутри сети с паролем | Р / Ч |
| D | Потеря задач при падении | `task_acks_late`, `task_reject_on_worker_lost`, `prefetch=1` | Р |
| I | Секреты интеграций в логах/БД | `secret_ref` вместо секрета, `scrub` в логах | Р |

### 9. Интеграции (TB3)

| STRIDE | Угроза | Меры | Статус |
|---|---|---|---|
| S | Подмена IdP-ответа (OIDC/SAML) | проверка подписи (JWKS/сертификат), `iss/aud/exp/nonce/state`, PKCE | П (integrations.py) |
| S | LDAP injection | экранирование DN/фильтров, LDAPS, bind от служебной учётки | П |
| T | Ложные данные из Platonus/LMS | адаптер валидирует схему; `sync_jobs.stats/error`; изменения помечены `source` | П |
| I | Утечка результатов в LMS | экспорт только по `results:export` + аудит, TLS к LMS | П |

## Остаточные риски

| Риск | Обоснование | Компенсация |
|---|---|---|
| Клиент может скрыть нарушения (виртуальная камера, подмена скрипта, второй монитор) | web-режим не гарантирует lockdown (§14) | технические события и `ai_fallback` видны проктору; live-видео/screen monitoring в Hybrid; SEB/desktop shell в будущей версии; human review |
| Access token живёт до 15 мин после деактивации | stateless JWT | пользователь перечитывается из БД → фактическая блокировка на первом запросе |
| Общий HS256-секрет для всех сервисов | простота on-premise | ротация через Vault; переход на RS256 при появлении внешних потребителей токенов |
| Hash-chain не защищает от полной подмены цепочки DBA | цепочка внутри той же БД | периодический экспорт «якорей» и бэкапы (runbook), WORM для evidence |
| Refresh в теле ответа доступен JS | поддержка не-cookie клиентов | CSP без `unsafe-eval`, короткий срок, reuse detection; можно отключить выдачу в теле для web-клиента конфигурацией |
| Ложные срабатывания детекторов и bias | ограничения моделей (`ai_models.limitations`) | human-in-the-loop, объяснимость, метрики §37, accommodations |

## Проверки безопасности (§29)

SAST (`bandit`, `ruff S*`), dependency scan (`pip-audit`, npm audit, SBOM), DAST на staging, pentest перед production (§31), тесты RBAC/кросс-tenant в `tests/test_*.py`, `tests/security/`.
