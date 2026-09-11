# ADR-008: Adapter/provider layer для внешних интеграций

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §2, §10, §17 (Integration, Notification), §19, §22, §36 (ADR-008) |

## Контекст

Платформа интегрируется с Platonus, Moodle/LMS (LTI 1.3 или REST), LDAP/AD (LDAPS), OIDC/SAML SSO, SMTP, SMS (§19). У разных вузов разные версии Platonus и LMS; API Platonus ограничен («в пределах доступного API»). Прямые вызовы vendor-API из доменной логики сделали бы Exam/User-сервисы зависимыми от конкретного поставщика.

## Решение

1. Все внешние интеграции реализуются через **adapter/provider layer** в отдельном пакете `services/integrations` (`proctoring_integrations`), подключаемом к API и worker как path-зависимость (ADR-015). Доменные сервисы работают с абстракциями (например `IdentityProvider`, `RosterProvider`, `GradebookExporter`, `NotificationProvider`), а не с SDK поставщиков.
2. Конфигурация подключений — `integration_connections` (`provider ∈ platonus|moodle_lti|lms_rest|ldap|oidc|saml|smtp|sms`, несекретный `config`, ссылка на секрет `secret_ref` — Vault/K8s Secret/env, §22). Секреты в БД не хранятся.
3. Синхронизации — асинхронные задания `sync_jobs` (Celery очередь `sync`, `run_scheduled` каждые 5 мин по `schedule_cron`), с `idempotency_key` и статистикой created/updated/skipped/errors. Синхронизированные сущности помечаются `external_id`/`source` (`groups.source`, `users.auth_provider`, `courses.external_id`, `exams.external_id`).
4. Уведомления — очередь `notifications` с провайдерами email (SMTP, `SMTP_*`) и SMS (`SMS_PROVIDER=console` по умолчанию — адаптер-заглушка для dev).
5. Аутентификация внешних пользователей: `users.auth_provider` + `external_id`; локальный пароль (`password_hash`) отсутствует для SSO/LDAP — `POST /auth/login` принимает только `local|platonus`.

## Причина

Независимость от vendors (§36): смена версии Platonus или LMS локализуется в адаптере; возможность тестировать домен с фейковыми провайдерами; on-premise-заказчики подключают только нужные адаптеры.

## Последствия

**Положительные:** изоляция vendor-специфики; единый мониторинг подключений (`status`, `status_message`, `last_sync_at`, §10).

**Отрицательные / риски:** абстракция может не покрыть особенности конкретного API (например, экспорт результатов в Platonus) → адаптеры допускают provider-специфичный `config`; интеграционные тесты с MySQL/Redis/MinIO и mock-серверами SSO/LMS (§29).

## Ссылки на код

- `services/integrations/proctoring_integrations/` (пакет `proctoring-integrations`), `services/reporting/`.
- `apps/api/pyproject.toml::[tool.uv.sources]` — path-зависимости.
- `apps/api/app/models/admin.py::IntegrationConnection`, `SyncJob`, `Notification`.
- `apps/worker/worker/celery_app.py` — очереди `sync`, `notifications`; `beat_schedule.integrations-scheduled-sync`, `notifications-dispatch`.
- `apps/api/app/core/config.py` — `smtp_*`, `sms_provider`.
- `apps/api/app/api/v1/integrations.py` (`/integrations`, в т.ч. `POST /integrations/platonus/sync` по §18), `apps/api/app/services/auth.py::login` (проверка `auth_provider`).

## Связанные ADR

ADR-011, ADR-015, ADR-018.
