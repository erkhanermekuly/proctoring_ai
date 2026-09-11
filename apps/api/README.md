# apps/api — FastAPI backend

Сервисы ТЗ §17 (Auth, User, Exam, Proctoring, Incident, Risk, Media, Reporting, Integration, Notification) в одном stateless-приложении с префиксом `/api/v1` и WebSocket `/api/v1/ws/*`.

```bash
uv sync --all-extras                 # окружение
uv run pytest -q                     # SQLite in-memory, demo-данные из app/bootstrap.py
uv run ruff check app
uv run uvicorn app.main:app --reload --port 8010
uv run alembic upgrade head          # миграции (db/migrations)
uv run python -m app.bootstrap       # роли, организация, admin, политики, AI-профили, demo
uv run python -m app.tools.export_openapi ../../docs/api/openapi.json
```

Структура: `app/core` (config, db, security, rbac, audit, middleware, metrics, storage, states, tasks), `app/models` (ТЗ §20), `app/schemas`, `app/services`, `app/api/v1`, `app/ws`. Конвенции — `docs/architecture/backend-conventions.md`.
