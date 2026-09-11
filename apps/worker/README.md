# apps/worker — Celery worker

Фоновые задачи ТЗ §17: верификация evidence (`media`), retention (`retention`), синхронизация интеграций (`sync`), уведомления (`notifications`), пересчёт риска (`risk`), watchdog сессий (offline/дедлайн). Расписание — `worker/celery_app.py` (`beat_schedule`).

```bash
uv sync --all-extras
uv run celery -A worker.celery_app:celery_app worker -B -l INFO -Q celery,media,sync,notifications,risk
```

Задачи вызывают async-сервисы API через `worker.tasks._async.run_with_db`; API ставит задачи по имени через `app.core.tasks.send_task` (без брокера — inline/периодическая проверка).
