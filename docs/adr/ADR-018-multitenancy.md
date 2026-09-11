# ADR-018: Многоарендность через `organizations`; `super_admin` только в SaaS

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §1, §4, §10, §21, §22 |

## Контекст

Целевые заказчики — университеты, колледжи, учебные центры (§1); on-premise — обязательный вариант, SaaS с white-label и tenant-лимитами — опция (§4 Super Admin, §10). Сервер не должен доверять `tenant_id`, переданному клиентом (§4). Object key MinIO начинается с `tenant/{tenant_id}` (§21).

## Решение

1. **Tenant = `organizations`** (`slug` уникален, `branding`, `limits`, `settings`, `locale_default`, `timezone`). Одна инсталляция может обслуживать одну организацию (on-premise) или много (SaaS, `SAAS_MODE=true`).
2. **Изоляция на уровне строк:** все доменные таблицы содержат `organization_id` (дочерние — через родителя); каждый запрос фильтруется по `CurrentUser.organization_id`, взятому из БД, а не из тела запроса (conventions, правило 1). `ensure_same_org()` отклоняет кросс-tenant доступ кодом `cross_tenant`; `super_admin` — единственная роль, которой разрешён доступ к чужим организациям.
3. **Аутентификация:** email уникален в пределах организации (`uq_users_org_email`); при совпадении email в разных организациях `POST /auth/login` требует `organization` (slug) — иначе 401 `organization_required`. Claim `org` в JWT сверяется с `users.organization_id` на каждом запросе; расхождение → 401.
4. **Глобальные шаблоны:** записи с `organization_id = NULL` в `proctoring_policies`, `ai_profiles`, `retention_rules`, `system_settings`, `localization_strings` — системные шаблоны/умолчания, видимые всем и редактируемые только `super_admin`; организация переопределяет их своими строками.
5. **Роли:** `admin` получает все permissions, кроме `tenants:manage` и `branding:manage`; `super_admin` — все (`ROLE_PERMISSIONS`). `super_admin` создаётся только в SaaS-режиме; в on-premise bootstrap создаёт организацию из `BOOTSTRAP_ORGANIZATION_*` и `admin`. Обе роли — административные (MFA обязателен, ADR-011).
6. **Realtime и хранилище:** канал `ws:org:{organization_id}` для дежурных прокторов организации; object key MinIO с префиксом `tenant/{organization_id}` позволяет lifecycle и удаление данных организации по префиксу; audit hash-chain ведётся по организации (ADR-010).
7. **Лимиты:** `organizations.limits` (например максимум concurrent sessions, объём evidence) проверяются сервисами при создании сессий/presign; превышение — 409/429 с кодом.

## Причина

Row-level multi-tenancy на одной БД — самый простой вариант для on-premise (одна организация) и достаточный для SaaS-пилота; отдельные БД/схемы на tenant усложнили бы миграции и бэкапы (§26) без выигрыша в безопасности при корректной фильтрации на backend (§4).

## Последствия

**Положительные:** единая кодовая база и миграции для on-premise и SaaS; тесты RBAC покрывают кросс-tenant сценарии; простое white-label через `branding`.

**Отрицательные / риски и меры:** пропущенный фильтр по `organization_id` = утечка между tenant → обязательное правило conventions, тесты `test_<domain>.py` с двумя организациями, code review; «шумный сосед» в SaaS → `limits` и rate limiting по организации; при требовании физической изоляции (крупный tenant) — отдельная инсталляция (on-premise), не отдельная схема.

## Ссылки на код

- `apps/api/app/models/auth.py::Organization` («Организация = tenant»), `User` (`uq_users_org_email`).
- `apps/api/app/api/deps.py` — `get_current_user` (проверка `org`), `ensure_same_org`, `CurrentUser.organization_id`.
- `apps/api/app/services/auth.py::find_user_for_login` — `organization_required`.
- `apps/api/app/core/rbac.py` — `_ADMIN` (без `TENANTS_MANAGE`, `BRANDING_MANAGE`), `_SUPER_ADMIN`, `ADMIN_ROLES`.
- `apps/api/app/core/config.py::saas_mode`, `bootstrap_organization_name/slug`; `apps/api/app/bootstrap.py::ensure_organization`.
- `apps/api/app/core/storage.py::object_key(tenant_id=…)`; `apps/api/app/ws/hub.py::channel_org`.
- `apps/api/app/models/admin.py` — `organization_id` nullable в `AIProfile`, `ProctoringPolicy`, `RetentionRule`, `SystemSetting`, `LocalizationString`.
- `docs/architecture/backend-conventions.md` — правило 1.

## Связанные ADR

ADR-010, ADR-011, ADR-012, ADR-017.
