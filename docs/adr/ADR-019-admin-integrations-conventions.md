# ADR-019: Административные домены: версионирование политик/AI-профилей, секреты интеграций, SSO exchange-code, экспорт отчётов

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §10, §15, §17, §19, §22, §37 |

## Контекст

ТЗ §10 требует управления политиками, AI-профилями, интеграциями, retention, аудитом и локализацией, §15 — версию/дату/автора у каждого набора весов, §22 — секреты только через Vault/K8s Secrets и фиксацию версий на старте сессии, §19 — adapter layer для Platonus/LDAP/SSO/LTI. Ряд деталей (схема номеров версий, где хранить умолчание организации, как передавать токены после SSO-редиректа, где хранить экспортированные файлы) ТЗ не задаёт. Ниже — принятые допущения.

## Решение

1. **Политики прокторинга** (`proctoring_policies`): изменение = новая запись с версией `policy-1.0.N` (patch увеличивается), старая запись получает `is_active=false` и остаётся для сессий, зафиксировавших её snapshot (ADR-014). Системные шаблоны (`organization_id IS NULL`) только для чтения — организация создаёт политику копией (`template_id`). Умолчание по режиму — `is_default` внутри организации, иначе системный шаблон; Hybrid — режим по умолчанию (§5). Валидация секций: `evidence.pre/post_seconds ∈ [5,10]` (§16), `retention_days ≥ 1`, `inference.min_fps ≥ 2`, `max_fps ≤ 10`, известные детекторы/backends.
2. **AI-профили** (`ai_profiles`): Low/Balanced/Strict — системные, только чтение (403 на PATCH/DELETE). Custom создаётся копией системного/другого профиля с переопределениями; каждое изменение — новая запись `custom-N` с `author` (id пользователя), `created_at`, `change_note`, `lineage_id` в `config`; проверка `config` по `packages/risk-engine/profiles.json` (сигналы, веса 0–1, γ, уровни, окна). Умолчание организации — `system_settings.key = "ai.default_profile_id"` (системная колонка `is_default` глобальна и не изменяется организацией).
3. **Секреты интеграций**: в `integration_connections.config` запрещены ключи, похожие на секрет (`*password`, `*secret`, `*token`, `*api_key`, `private_key_pem`…) — 422; секреты передаются только `secret_ref = env:NAME | file:/path` и никогда не возвращаются в API/аудит (`has_secret: bool`).
4. **Sync jobs**: `POST /integrations/platonus/sync` и `/ldap/sync` создают `sync_jobs` с `Idempotency-Key`; при наличии брокера задача уходит в очередь `sync` (`worker.tasks.sync.*`), без брокера выполняется inline тем же сервисом (`app.services.integrations.run_*_sync`). Внешние экзамены Platonus импортируются как `DRAFT` (содержание задаёт преподаватель), дисциплины — курсы с владельцем-инициатором. Периодический запуск (`schedule_cron`) реализован упрощённо: beat каждые 5 минут, не чаще одного раза в сутки на подключение (полноценный cron — при необходимости отдельным ADR).
5. **SSO / LTI**: `state`/`nonce`/PKCE хранятся в idempotency-store (Redis или локально) с TTL 10 минут и одноразовым использованием; после callback (OIDC/SAML ACS/LTI launch) backend выпускает одноразовый **exchange-code**, фронтенд получает его редиректом `FRONTEND_URL/auth/sso/callback?code=…` и обменивает через `POST /integrations/sso/exchange` на TokenPair (`issue_tokens`). Так токены не попадают в URL/историю браузера. SAML требует optional-зависимость `python3-saml` — без неё 501 `adapter_unavailable`. Пользователи внешних систем создаются/обновляются по `(auth_provider, external_id)` либо email, без пароля; роли — только student/teacher/proctor/committee.
6. **Экспорт отчётов**: файлы сохраняются в MinIO bucket `exports` как `media_files(media_kind="export")` с retention по правилу `exports` и выдаются presigned URL; в тестах/при недоступном хранилище файл возвращается напрямую в ответе. Каждый экспорт аудируется (`reports.export`). Студент получает отчёт только по своей сессии без evidence и факторов risk.
7. **Настройки/consent/локализация**: `system_settings.is_secret` маскируются `***` в ответах и аудите; `consent_notice` (`{version, text{ru,kk,en}, scopes}`) читается любым аутентифицированным; публичный словарь `GET /localization/{locale}` выбирает организацию по заголовку `X-Organization` (slug) либо первую активную.

## Причина

Минимальные, безопасные и расширяемые варианты: версии как новые строки (а не in-place) обеспечивают воспроизводимость (§22, §37); запрет секретов в config исключает утечку через API/аудит/бэкапы; exchange-code — стандартный способ передать сессию из redirect-flow в SPA без токенов в URL; inline-выполнение sync без брокера упрощает on-premise пилот и тесты.

## Последствия

**Положительные:** полная история политик/профилей с автором и заметкой; единый adapter layer и один код sync для worker и API; SSO-flow без токенов в URL; экспорт под retention.

**Отрицательные / риски и меры:** рост числа строк версий — фильтр `include_inactive`; локальный idempotency-store не разделяется между репликами API — в production обязателен Redis (ADR-006); упрощённый cron — документировано, расширяемо; SAML — optional extra.

## Ссылки на код

- `apps/api/app/services/policies.py`, `ai_profiles.py`, `settings.py`, `audit_query.py`, `monitoring.py`, `localization.py`, `integrations.py`, `reports.py`; роутеры `apps/api/app/api/v1/{policies,ai,admin,audit,monitoring,localization,notifications,integrations,reports}.py`.
- `apps/api/app/schemas/integrations.py::reject_secret_keys`; `apps/worker/worker/tasks/{sync,notifications}.py`.
- Тесты: `apps/api/tests/test_{policies,ai,admin,audit,monitoring,localization,notifications,integrations,reports,users,organizations}.py`.

## Связанные ADR

ADR-007 (версии моделей/политик), ADR-008 (adapter layer), ADR-010 (audit hash-chain), ADR-011 (auth/MFA), ADR-014 (snapshot версий в сессии), ADR-018 (multitenancy).
