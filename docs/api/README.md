# REST API (ТЗ §17, §18)

Спецификация OpenAPI генерируется из кода: `make openapi` → `docs/api/openapi.json` (`apps/api/app/tools/export_openapi.py`); интерактивная документация `/docs`, `/redoc` доступна вне production. WebSocket — [websocket.md](websocket.md). Конвенции реализации — [../architecture/backend-conventions.md](../architecture/backend-conventions.md).

## Общие правила

| Аспект | Правило |
|---|---|
| Префикс и версия | `/api/v1` (`settings.api_prefix`); изменения, ломающие контракт, — новая версия префикса |
| Формат | JSON (UTF-8); все timestamps — ISO 8601 UTC с суффиксом `Z` (`core/time.py::iso`); сервер — источник истины времени (`GET /api/v1/time`) |
| Аутентификация | `Authorization: Bearer <access JWT>` (15 мин). Получение/обновление — `/auth/*` (ниже). Refresh — в теле ответа **и** в cookie `proctoring_refresh` (HttpOnly, Secure, SameSite=Strict, path `/api/v1/auth`) |
| CSRF | при `POST /auth/refresh` по cookie обязателен заголовок `X-Requested-With: XMLHttpRequest`; остальные запросы — только Bearer |
| Авторизация | RBAC permissions (`docs/security/rbac-matrix.md`); `403 forbidden {details.required: [...]}`; `403 mfa_required` для админ-операций без MFA; `403 cross_tenant` |
| Идемпотентность | критические POST принимают заголовок `Idempotency-Key` (повтор → тот же ответ, кэш 24 ч); ответы/события — `idempotency_key` / `client_event_id` в теле (ADR-009) |
| Rate limiting | fixed window на IP/пользователя/сессию: `auth 10/60`, `upload 60/60`, `events 600/60`, `admin 300/60`, default `1200/60` → `429 rate_limited {details: {bucket, limit, window}}` |
| Пагинация | query `page` (≥ 1, default 1), `page_size` (1..500, default 50) → `Page {items, total, page, page_size}` |
| Корреляция | ответ содержит `X-Correlation-Id` (принимается входящий `X-Correlation-Id`/`X-Request-Id`); тот же id — в теле ошибок, логах, аудите, WS-конверте |
| Кэширование | `Cache-Control: no-store` для всех ответов API |
| Локализация | сообщения об ошибках — на русском, нейтральные; UI-строки — `localization.py` |

### Формат ошибки

```json
{
  "error": {"code": "invalid_transition", "message": "Недопустимый переход session: COMPLETED → IN_PROGRESS", "details": null},
  "correlation_id": "c0a8f3…"
}
```

| HTTP | `code` | Когда |
|---|---|---|
| 400 | `bad_request` | общая ошибка запроса |
| 401 | `unauthorized`, `token_expired`, `token_invalid`, `user_inactive`, `invalid_credentials`, `account_locked`, `organization_required`, `refresh_missing/invalid/expired/reused`, `mfa_invalid` | аутентификация |
| 403 | `forbidden`, `mfa_required`, `csrf`, `cross_tenant`, `mfa_already_enabled` | авторизация |
| 404 | `not_found` | объект не найден или не принадлежит организации |
| 409 | `conflict`, `invalid_transition` | конфликт версий/попыток; недопустимый переход state machine |
| 422 | `validation_failed` (`details` = ошибки Pydantic) | валидация |
| 429 | `rate_limited` | лимит запросов |

## Реализованные endpoints (Sprint 1: auth, health)

| Метод и путь | Права | Описание | Модуль |
|---|---|---|---|
| `POST /auth/login` | — (rate limit auth) | `{email\|username, password, organization?}` → `TokenPair {access_token, refresh_token, expires_in, mfa_required, mfa_setup_required, mfa_token?}`; для admin с MFA — `mfa_required=true` и `mfa_token` (5 мин) | `auth.py` |
| `POST /auth/mfa/verify` | mfa_token | `{mfa_token, code}` (TOTP или recovery) → `TokenPair` с `mfa=true` | `auth.py` |
| `POST /auth/refresh` | refresh (тело или cookie + `X-Requested-With`) | ротация refresh; reuse → 401 `refresh_reused` и отзыв семейства | `auth.py` |
| `POST /auth/logout?everywhere=` | Bearer | отзыв refresh (текущего или всех); аудит | `auth.py` |
| `GET /auth/me` | Bearer | `MeResponse {user, roles, permissions, mfa_passed, organization, server_time}` | `auth.py` |
| `POST /auth/mfa/setup` | Bearer | `{secret, otpauth_uri}` | `auth.py` |
| `POST /auth/mfa/enable` | Bearer | `{code}` → `{enabled, recovery_codes[8]}`; аудит | `auth.py` |
| `POST /auth/mfa/disable` | Bearer | `{code}`; запрещено для admin-ролей | `auth.py` |
| `POST /auth/password` | Bearer | `{current_password, new_password ≥ 10}`; отзыв всех сессий | `auth.py` |
| `GET /health` · `GET /ready` · `GET /time` | — | liveness / readiness (MySQL, Redis) / серверное время | `health.py` |
| `GET /metrics` (без префикса) | сеть | Prometheus | `main.py` |

## Минимальные endpoints ТЗ §18 → модули

Все роутеры подключены в `api/v1/router.py` с фиксированными префиксами; домены реализуются параллельно по conventions. Столбец «Схемы» — уже существующие Pydantic-контракты в `app/schemas/`.

| Endpoint ТЗ §18 | Модуль (`app/api/v1/`) | Права | Схемы / поведение |
|---|---|---|---|
| `POST /auth/login` | `auth.py` | — | реализовано (см. выше) |
| `GET /exams/{id}` | `exams.py` | `exams:read` (студент — только назначенные) | экзамен, правила, окно, режим, требования к браузеру; без правильных ответов |
| `POST /sessions` | `sessions.py` | `sessions:take` | создание попытки (`attempt_no`, `max_attempts`, окно назначения) → `CREATED`; `Idempotency-Key` |
| `PATCH /sessions/{id}/answers` | `sessions.py` | `sessions:take` (владелец), только `IN_PROGRESS/TEMP_OFFLINE` | autosave: `[{question_id, answer, version, idempotency_key, client_timestamp}]` → ревизии с `server_timestamp`; метрика `autosave_latency` |
| `POST /sessions/{id}/heartbeat` | `sessions.py` | `sessions:take` | `{seq, last_event_seq, client_time}` → `{server_time, acked_event_seq, status, deadline_at, remaining_seconds}` (`session_runtime.process_heartbeat`) |
| `POST /sessions/{id}/events` | `sessions.py` | `sessions:take`; rate limit `events` | `EventBatchIn {events[≤500], client_time}` → `EventBatchResult {accepted, duplicates, rejected[], acked_event_seq, server_time, client_offset_ms, incidents_created, risk}` |
| `POST /sessions/{id}/incidents` | `sessions.py` / `incidents.py` | `incidents:create_manual` | `ManualIncidentIn {severity, comment, observed_type?, started_at?, ended_at?}` → `IncidentOut` (PROCTOR_MANUAL) |
| `POST /media/presign` | `media.py` | владелец сессии (`sessions:take`) или проктор; rate limit `upload` | `PresignIn` → `PresignOut {media_id, bucket, object_key, upload_mode, upload{url,method,headers,expires_in}, stream_upload_path, retention_until}`; далее `complete`, `download` (ADR-017) |
| `GET /proctor/live` | `proctor.py` | `proctor:live` | `?exam_id=` → `LiveOut {exam_id, server_time, total, participants[LiveParticipant]}` — очередь по risk score, статус сенсоров, последние события; также список экзаменов `ProctorExamOut`, карточка `SessionCard`, `MessageIn`, `TerminateIn` |
| `PATCH /incidents/{id}/review` | `incidents.py` | `incidents:review` (пересмотр решений — `incidents:final`) | `ReviewIn {decision, comment?, severity_override?}` → `IncidentOut`; `assert_transition`, `incident_reviews`, аудит, WS `incident.reviewed`; также `escalate`, `resolve`, `IncidentDetail`, `TimelineOut` |
| `GET /reports/sessions/{id}` | `reports.py` | `results:read_own` (владелец) / `results:read` / `reports:read` | результат, инциденты, риск с версиями профиля/моделей, evidence-ссылки (по правам), таймлайн |
| `POST /integrations/platonus/sync` | `integrations.py` | `integrations:manage` 🔐; rate limit `admin` | `{connection_id, job_type, idempotency_key}` → `SyncJob` (очередь `sync`) |

Прочие роутеры и их префиксы: `/users`, `/organizations`, `/courses`, `/questions`, `/identity`, `/risk` (объяснение, таймлайн, preview — `schemas/risk.py`), `/appeals` (`schemas/appeals.py`), `/notifications`, `/ai`, `/policies`, `/admin`, `/audit` (в т.ч. `verify_chain`), `/monitoring`, `/localization`. Точные пути и схемы — в `openapi.json` после реализации.

## Соглашения для клиентов

1. Храните access token в памяти; refresh — cookie (web) или защищённое хранилище (иные клиенты). Обновляйте за 1–2 минуты до `expires_in`.
2. Для autosave/событий генерируйте ключи идемпотентности **до** отправки и сохраняйте вместе с данными в IndexedDB; повторяйте отправку с exponential backoff (1→2→4…≤60 с).
3. Синхронизируйте часы по `server_time` из ответов (`client_offset_ms`), таймер стройте от `deadline_at`.
4. Обрабатывайте `409 invalid_transition` как сигнал перечитать состояние сессии (`session.status` по WS или REST).
5. Не полагайтесь на `4xx`-тексты для логики — используйте `error.code`.

## Экспорт спецификации

```bash
make openapi            # cd apps/api && uv run python -m app.tools.export_openapi ../../docs/api/openapi.json
```

Файл `docs/api/openapi.json` входит в комплект поставки (§32) и обновляется в CI при изменении роутеров.
