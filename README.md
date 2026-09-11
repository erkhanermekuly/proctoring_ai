# Платформа онлайн-прокторинга и контролируемых дистанционных экзаменов

Монорепозиторий реализации по техническому заданию `ТЗ_Система_онлайн_прокторинга_AI_полная_версия.pdf` (далее — ТЗ). ТЗ — единственный обязательный источник требований; каждое решение в коде и документации ссылается на его разделы (§N). Порядок работы с ТЗ и принятые допущения зафиксированы в [docs/adr](docs/adr/README.md).

**Ключевой принцип (ТЗ §1, §38):** единичный AI-сигнал не является доказанным нарушением. AI обнаруживает события, оценивает их качество и устойчивость во времени, объединяет независимые сигналы в объяснимую риск-оценку; окончательное решение принимает проктор, преподаватель или экзаменационная комиссия.

## Что реализовано

| Область ТЗ | Реализация |
|---|---|
| §4 Роли и RBAC | 6 ролей, permissions на backend и frontend, MFA для админ-ролей, аудит с hash-chain — `apps/api/app/core/{rbac,audit}.py` |
| §5 Режимы | Manual / Hybrid (по умолчанию) / Full AI / Recorded Review — шаблоны политик в `app/bootstrap.py` |
| §7–§10 Функции ролей | `apps/web/src/features/{student,teacher,proctor,committee,admin}` |
| §11 Модуль тестирования | 10 типов вопросов, серверное время, autosave с версиями и IndexedDB, offline-синхронизация, автооценивание — `app/services/{sessions,grading,questions}.py` |
| §12 Идентификация | face verification + liveness, порог из политики, retry при низком качестве, ручное подтверждение проктором — `app/services/identity.py` |
| §13–§14 Client AI и контроль браузера | `packages/client-ai` (MediaPipe / ONNX Runtime Web, WebGPU→WASM/CPU, Web Workers, 2–10 FPS, temporal confirmation, browser guard) |
| §15 Risk Engine | `packages/risk-engine` — Python (сервер) и TypeScript (браузер) с эквивалентностью по `vectors.json`; профили Low/Balanced/Strict/Custom; объяснимость |
| §16 Event-based evidence | encrypted ring buffer в браузере, presigned upload / backend streaming, SHA-256, retention, аудит просмотра — `app/services/media.py` |
| §17–§18 Сервисы, REST, WebSocket | FastAPI `/api/v1/*`, WebSocket `/api/v1/ws/*` (Redis Pub/Sub), спецификация `packages/contracts/ws-events.md` |
| §19 Интеграции | adapter layer: Platonus, LTI 1.3, LDAP(S), OIDC, SAML, SMTP, SMS — `services/integrations` |
| §20–§21 Данные | MySQL 8 (SQLAlchemy 2.0, Alembic `db/migrations`), MinIO (object key `tenant/{tenant}/exam/{exam}/session/{session}/...`) |
| §22–§23 Безопасность, offline | Argon2id, JWT + refresh rotation, CSP/HSTS, rate limiting, идемпотентность, heartbeat/TEMP_OFFLINE, server deadline |
| §24–§26 Масштабирование, observability, DevOps | Docker Compose (пилот), Helm (Medium/Large), Prometheus/Grafana/Loki, CI/CD, k6 500→10k, backup/PITR — `infra/`, `.github/`, `tests/load` |
| §29 Тестирование | pytest (API), vitest (web, client-ai, risk-engine), Playwright (`tests/e2e`), k6, security (`tests/security`) |
| §32 Комплект поставки | см. [docs/README.md](docs/README.md) |

## Интерфейс

Визуальный язык платформы построен на казахстанской традиции: **көк** (небесная синева) как основной цвет,
**алтын** (золото) в орнаменте, тонкий декоративный слой **ою-өрнек** — қошқар мүйіз, шаңырақ, ботагөз, су.
Орнамент всегда декоративен: он скрыт от screen reader, не перекрывает контент и отключается в режиме
повышенного контраста.

- Дизайн-токены и орнаментальные текстуры: `packages/ui` (`tokens.css`, `ornaments.css`).
- Компоненты и правила: [docs/architecture/design-system.md](docs/architecture/design-system.md).
- Айдентика и применение орнамента: [docs/architecture/visual-identity.md](docs/architecture/visual-identity.md).
- Четыре темы: системная, светлая, тёмная, повышенного контраста; три языка: ru / kk / en.
- Проверка контраста токенов (WCAG 2.1 AA, ТЗ §27): `npm run check:contrast --workspace apps/web`.
- Быстрая навигация в интерфейсе: `Ctrl/⌘ + K`.

## Структура репозитория (ТЗ §33)

```
apps/            web (React 18 + TS + Vite), api (FastAPI), worker (Celery)
packages/        client-ai, risk-engine, contracts, ui
services/        integrations (adapter layer), reporting
infra/           docker (Compose), helm, terraform, ansible, monitoring
db/migrations/   Alembic
tests/           e2e (Playwright), load (k6), security
docs/            ADR, архитектура (C4, ER, data dictionary), безопасность, AI model cards, API, руководства, runbook
```

## Быстрый старт (пилот, Docker Compose — ТЗ §6.1, §24)

```bash
cp .env.example .env            # замените секреты
make up                          # mysql, redis, minio, api, worker, web, gateway
make up-monitoring               # prometheus, grafana, loki (профиль monitoring)
```

После запуска:

- Web UI: <https://localhost:8088> (без TLS — <http://localhost:8080>)

  Проверка оборудования перед экзаменом (камера, микрофон, захват экрана) работает только
  в secure context, поэтому со сторонней машины стенд нужно открывать по https. Сертификат
  самоподписанный, выпускается `make dev-cert` (в него попадают localhost и IP-адреса машины;
  дополнительные хосты — `make dev-cert HOSTS="exam.example.edu 10.0.1.26"`). Браузер один раз
  покажет предупреждение — его нужно принять. Для боевого стенда нужен доверенный сертификат,
  см. `infra/docker/nginx/tls.conf.example` (ТЗ §22).
- API / OpenAPI: <https://localhost:8088/api/v1/health>, <http://localhost:8010/docs>
- Grafana: <http://localhost:3031>, Prometheus: <http://localhost:9091>, MinIO Console: <http://localhost:9011>

Порты выбраны так, чтобы не конфликтовать с другими сервисами на хосте (см. `.env.example`, ADR-016).

Миграции и bootstrap (роли, организация, администратор, шаблоны политик, AI-профили, retention) выполняются при старте контейнера API (`RUN_MIGRATIONS`, `RUN_BOOTSTRAP`). Демо-данные создаются при `SEED_DEMO_DATA=true` (только вне production):

| Роль | Логин | Пароль |
|---|---|---|
| Администратор | admin@example.edu | из `BOOTSTRAP_ADMIN_PASSWORD` (требуется настроить MFA при первом входе) |
| Преподаватель | teacher@example.edu | Demo-Pass-123! |
| Проктор | proctor@example.edu | Demo-Pass-123! |
| Комиссия | committee@example.edu | Demo-Pass-123! |
| Студенты | student@example.edu, student2@…, student3@… | Demo-Pass-123! |

Модели Client AI (MediaPipe Face Landmarker, ONNX object detector, face embedder) не входят в репозиторий: см. `packages/client-ai/models/README.md` и `make models-sync`. Без моделей движок работает в режиме browser guard + liveness-only и сообщает `client_ai_fallback`.

## Разработка

```bash
# backend
cd apps/api && uv sync --all-extras && uv run pytest -q && uv run ruff check app
# frontend и пакеты
npm install && npm run typecheck --workspaces --if-present && npm test --workspaces --if-present
# risk engine (Python)
cd packages/risk-engine/python && PYTHONPATH=. python -m pytest -q tests
# OpenAPI
make openapi   # → docs/api/openapi.json
```

Конвенции бэкенда: [docs/architecture/backend-conventions.md](docs/architecture/backend-conventions.md). Развёртывание, backup/PITR, DR: [docs/operations/deployment.md](docs/operations/deployment.md).

## Документация

- [docs/README.md](docs/README.md) — индекс и соответствие комплекту поставки (ТЗ §32)
- [docs/adr](docs/adr/README.md) — архитектурные решения (ADR-001…008 из ТЗ §36 + допущения)
- [docs/architecture](docs/architecture/overview.md) — C4, sequence, state machines, ER, data dictionary, масштабирование, observability
- [docs/security](docs/security/threat-model.md) — threat model, чек-лист ASVS, RBAC-матрица, шаблон privacy notice
- [docs/ai](docs/ai/model-cards.md) — model cards, каталог событий, Risk Engine, протокол оценки (ТЗ §37)
- [docs/api](docs/api/README.md) — REST и WebSocket
- [docs/manuals](docs/manuals/) — руководства администратора, преподавателя, проктора и студента
- [docs/operations](docs/operations/) — deployment, runbook, backup/restore/DR
- [CHANGELOG.md](CHANGELOG.md)

## Ограничения текущей версии

- Live-видео и просмотр экрана в реальном времени (WebRTC) не входят в базовую поставку: интерфейс показывает флаги разрешения по политике, трансляция подключается отдельно (ТЗ §6.1: WebRTC только при необходимости).
- Строгий lockdown (Safe Exam Browser / desktop shell) предусмотрен как следующая версия (ТЗ §14); в web-режиме невозможно гарантировать блокировку ОС.
- SAML2 требует установки optional-зависимости `python3-saml` (extras `saml`).
