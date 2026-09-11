# ADR-015: Монорепозиторий — uv path-зависимости, npm workspaces, Alembic в `db/migrations`

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §6.1, §26, §32, §33 |

## Контекст

ТЗ §33 рекомендует структуру `apps/{web,api,worker}`, `packages/{client-ai,risk-engine,contracts,ui}`, `services/{integrations,reporting}`, `infra/*`, `db/migrations`, `tests/{e2e,load,security}`, `docs`. Risk Engine и каталоги событий/состояний должны быть **одним источником истины** для Python-бэкенда и TypeScript-клиента; CI должен собирать immutable-образы и проверять миграции (§26).

## Решение

1. **Python (uv):** `apps/api/pyproject.toml` объявляет зависимости `risk-engine`, `proctoring-integrations`, `proctoring-reporting` как editable path-зависимости (`[tool.uv.sources]`, `../../packages/risk-engine/python`, `../../services/integrations`, `../../services/reporting`); `apps/worker` зависит от `proctoring-api` (`../api`) и переиспользует `app.core.*`, модели и `ws.publish_event_sync`. Lock-файлы `uv.lock` фиксируют версии; образы собираются `uv sync --no-dev --frozen`.
2. **JavaScript (npm workspaces):** корневой `package.json` объявляет workspaces `apps/web`, `packages/client-ai`, `packages/risk-engine`, `packages/contracts`, `packages/ui`, `tests/e2e`; скрипты `build/test/lint/typecheck --workspaces --if-present`. `@proctoring/contracts` экспортирует `events.json`/`states.json` и типы; `@proctoring/risk-engine` — TS-порт с теми же `profiles.json`/`vectors.json`.
3. **Контракты как данные:** `packages/contracts/{events.json,states.json}` и `packages/risk-engine/profiles.json` читаются Python-кодом напрямую (`app/core/states.py`, `risk_engine/profiles.py`) по относительному пути в монорепозитории или по переменным `PROCTORING_CONTRACTS_DIR`, `PROCTORING_EVENT_CATALOG`, `RISK_ENGINE_PROFILES` (в Docker-образах — `/srv/packages/...`).
4. **Alembic:** конфигурация `apps/api/alembic.ini` с `script_location = ../../db/migrations`; `db/migrations/env.py` добавляет `apps/api` в `sys.path`, импортирует `app.models`, использует `MIGRATION_DATABASE_URL` (привилегированная учётка) с автоконвертацией async-драйверов в sync (`aiomysql→pymysql`, `aiosqlite→sqlite`), `compare_type=True`, `render_as_batch` для SQLite. Имена файлов миграций `YYYYMMDD_<rev>_<slug>`; в CI — job `migration-test` на MySQL 8.
5. **Dockerfile'ы** копируют только нужные пакеты (`packages/risk-engine`, `packages/contracts`, `services/*`, `db/migrations`, `apps/api|worker`), собираются от непривилегированного пользователя `proctoring` (uid 10001), тегируются версией (latest в production запрещён, §26).
6. **Тесты:** pytest в `apps/api/tests` (SQLite in-memory, без Redis), Vitest в workspaces, e2e/load/security — в `tests/`.
7. `Makefile` — единая точка входа (`setup`, `up`, `migrate`, `seed`, `test`, `lint`, `openapi`, `k6`, `backup`).

## Причина

Единый репозиторий гарантирует согласованность контрактов между клиентом и сервером в одном PR (изменение `events.json` сразу проверяется и Python-, и TS-тестами), path-зависимости избавляют от приватного реестра пакетов для on-premise, Alembic вне `apps/api` соответствует §33 и позволяет применять миграции из отдельного job/initContainer без кода API.

## Последствия

**Положительные:** атомарные изменения контрактов; воспроизводимые сборки (`uv.lock`, `package-lock.json`); простой onboarding (`make setup`).

**Отрицательные / риски:** editable path-зависимости требуют копирования всех пакетов в образ (см. Dockerfile); изменение `app.core` затрагивает и worker — совместимость проверяется общим CI; при выносе пакета в отдельный репозиторий нужно публиковать wheel и обновить `[tool.uv.sources]`.

## Ссылки на код

- `apps/api/pyproject.toml`, `apps/worker/pyproject.toml` — `[tool.uv.sources]`.
- `package.json` (workspaces), `packages/contracts/package.json`, `packages/risk-engine/package.json`.
- `apps/api/alembic.ini`, `db/migrations/env.py`, `db/migrations/README.md`.
- `apps/api/Dockerfile`, `apps/worker/Dockerfile`, `apps/api/entrypoint.sh` (`alembic upgrade head`, `python -m app.bootstrap`).
- `apps/api/app/core/states.py::_contracts_dir`, `packages/risk-engine/python/risk_engine/profiles.py::_candidates`.
- `Makefile`.

## Связанные ADR

ADR-007, ADR-008, ADR-016.
