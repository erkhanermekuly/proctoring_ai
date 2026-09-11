# Документация платформы онлайн-прокторинга

Источник требований — ТЗ «Платформа онлайн-прокторинга и контролируемых дистанционных экзаменов» (`ТЗ_Система_онлайн_прокторинга_AI_полная_версия.pdf` в корне репозитория). Ссылки вида «§N» указывают на его разделы. Вся документация — на русском; диаграммы — Mermaid (рендерятся GitHub/GitLab/VS Code).

## Начать отсюда

1. [Обзор архитектуры](architecture/overview.md) — цели, роли, режимы, стек, карта сервисов.
2. [ADR](adr/README.md) — 18 архитектурных решений с обоснованием и ссылками на код.
3. [Конвенции бэкенда](architecture/backend-conventions.md) — обязательные правила для всех доменов.
4. [REST API](api/README.md) и [WebSocket](api/websocket.md).
5. [Глоссарий](glossary.md).

## Структура

| Раздел | Содержание |
|---|---|
| `adr/` | [Индекс и шаблон](adr/README.md); ADR-001…008 (таблица §36), ADR-009…018 (решения, принятые в коде) |
| `architecture/` | [overview](architecture/overview.md), C4: [context](architecture/c4-context.md) · [container](architecture/c4-container.md) · [component API](architecture/c4-component-api.md); [sequence-diagrams](architecture/sequence-diagrams.md); [state-machines](architecture/state-machines.md); [er-diagram](architecture/er-diagram.md); [data-dictionary](architecture/data-dictionary.md); [data-flow-privacy](architecture/data-flow-privacy.md); [scaling](architecture/scaling.md); [observability](architecture/observability.md); [backend-conventions](architecture/backend-conventions.md); `tools/gen_data_dictionary.py` |
| `architecture/` (UI) | [design-system](architecture/design-system.md), [visual-identity](architecture/visual-identity.md) — дизайн-система и орнамент ою-өрнек |
| `security/` | [threat-model](security/threat-model.md) (STRIDE), [security-checklist](security/security-checklist.md) (§22 + OWASP), [rbac-matrix](security/rbac-matrix.md), [privacy-notice-template](security/privacy-notice-template.md) (ru/kk/en) |
| `ai/` | [model-cards](ai/model-cards.md), [evaluation-protocol](ai/evaluation-protocol.md) (§37), [risk-engine](ai/risk-engine.md) (§15), [event-catalog](ai/event-catalog.md) (§34), [detectors](ai/detectors.md) (§13) |
| `api/` | [README](api/README.md) (REST), [websocket](api/websocket.md), [openapi.json](api/openapi.json) (генерируется `make openapi`) |
| `operations/` | [deployment](operations/deployment.md), [runbook](operations/runbook.md), [backup/restore/DR](operations/backup-restore-dr.md) |
| `manuals/` | [администратор](manuals/admin.md), [преподаватель](manuals/teacher.md), [проктор](manuals/proctor.md), [студент](manuals/student.md) (§31) |

## Соответствие комплекту поставки (ТЗ §32)

| Позиция §32 | Где | Статус |
|---|---|---|
| Frontend source code | `apps/web`, `packages/ui`, `packages/contracts` | в разработке |
| Backend source code | `apps/api`, `apps/worker`, `services/*`, `packages/risk-engine/python` | Sprint 0–1 готовы; домены параллельно |
| Client AI package | `packages/client-ai`, `packages/risk-engine/src` | в разработке |
| MySQL migrations | `db/migrations` (Alembic, `apps/api/alembic.ini`) | инфраструктура готова |
| Docker/Helm manifests | `infra/docker`, `infra/helm`, `apps/*/Dockerfile`, [deployment](operations/deployment.md) | пилот Compose |
| OpenAPI specification | `docs/api/openapi.json` (+ [api/README](api/README.md)) | генерируется из кода |
| WebSocket event specification | [api/websocket.md](api/websocket.md), `packages/contracts/ws-events.md` | готово |
| ER diagram и data dictionary | [architecture/er-diagram.md](architecture/er-diagram.md), [architecture/data-dictionary.md](architecture/data-dictionary.md) (генерируются по моделям) | готово, 43 таблицы |
| C4/UML diagrams | [c4-context](architecture/c4-context.md), [c4-container](architecture/c4-container.md), [c4-component-api](architecture/c4-component-api.md), [sequence-diagrams](architecture/sequence-diagrams.md), [state-machines](architecture/state-machines.md) | готово |
| Threat model и security checklist | [security/threat-model.md](security/threat-model.md), [security/security-checklist.md](security/security-checklist.md) | готово (статусы по коду) |
| AI model cards/versions/metrics/limitations | [ai/model-cards.md](ai/model-cards.md), [ai/evaluation-protocol.md](ai/evaluation-protocol.md), реестр `ai_models`/`ai_model_versions` | карты готовы; метрики — после измерения §37 |
| Unit, integration, E2E, load tests | `apps/api/tests`, `packages/*/test(s)`, `tests/e2e`, `tests/load`, `tests/security` | по спринтам §30 |
| Operations runbook | [operations/runbook.md](operations/runbook.md) | готово |
| Backup/restore/DR documentation | [operations/backup-restore-dr.md](operations/backup-restore-dr.md), `infra/docker/backup/`, `Makefile backup` | готово |
| User manuals | [manuals/](manuals/) — admin, teacher, proctor, student | готово |
| Release notes/changelog | `CHANGELOG.md` (корень) | по релизам |

## Как обновлять документацию

- ER-диаграмма и словарь данных: после изменения моделей выполнить
  `cd apps/api && APP_ENV=test DATABASE_URL=sqlite+aiosqlite:///:memory: REDIS_URL= .venv/bin/python ../../docs/architecture/tools/gen_data_dictionary.py`
  (генератор сообщит о колонках без описания — дополнить `COLUMN_DOCS`).
- RBAC-матрица и каталог событий генерируются из `app/core/rbac.py`, `packages/contracts/events.json`, `packages/risk-engine/profiles.json` — при их изменении перегенерировать (см. заголовки файлов).
- OpenAPI: `make openapi`.
- Новое архитектурное решение — новый ADR по шаблону из [adr/README.md](adr/README.md).
