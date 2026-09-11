# ADR-006: Stateless API-сервисы и Redis как общий слой состояния

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §6.1, §17, §18, §22, §24, §26, §36 (ADR-006) |

## Контекст

Все API-сервисы должны быть stateless (§17); профиль Medium/Large требует 3–5+ реплик API, WS-реплики, Redis HA (§24); rolling/blue-green deployment не должен разрывать активные экзамены (§26). Realtime-события (§18) должны доходить до проктора независимо от того, какая реплика приняла событие студента.

## Решение

1. Реплики API не хранят состояние запросов в памяти: аутентификация по JWT (ADR-011), сессии экзамена и heartbeat — в MySQL, всё межрепликовое — в Redis.
2. Redis используется для: (a) **Pub/Sub** WebSocket-рассылки между репликами (`ws:*`, ADR-012); (b) **rate limiting** fixed-window (`rl:{bucket}:{key}:{slot}`); (c) **кэша идемпотентности** (`idem:{scope}:{key}`, TTL 24 ч); (d) **брокера и result backend Celery** (`redis://…/1`, `/2`); (e) метрик `redis_memory`, `celery_queue_depth`.
3. Деградация: при недоступности Redis rate limit и идемпотентность переключаются на in-memory (корректно только для одной реплики), WS-hub работает в локальном режиме — сервис не падает, но горизонтальное масштабирование в этом состоянии не гарантируется (логи `ws_hub_local_mode`, `ws_hub_redis_unavailable`).
4. Долгие операции (retention, верификация загрузок, синхронизации, уведомления, пересчёт риска, watchdog сессий) вынесены в Celery worker с очередями `celery, media, sync, notifications, risk`; `task_acks_late`, `prefetch=1` — безопасный рестарт.
5. Health/readiness: `/api/v1/health` (liveness), `/api/v1/ready` (MySQL+Redis), Docker HEALTHCHECK — для rolling update без разрыва.

## Причина

Horizontal scaling (§36): любая реплика обслуживает любой запрос, WebSocket-клиенты могут висеть на разных подах, балансировщик не требует sticky sessions.

## Последствия

**Положительные:** масштабирование добавлением реплик; простая замена подов; единые лимиты на весь кластер.

**Отрицательные / риски:** Redis — общая точка отказа для realtime и лимитов → Redis HA/Sentinel в профиле Medium+ (§24); Pub/Sub без персистентности — сообщение, отправленное во время реконнекта клиента, теряется → клиент после reconnect перечитывает состояние по REST (`GET /proctor/live`, `exam.time_sync` при подключении).

## Ссылки на код

- `apps/api/app/core/redis.py` — `get_redis()` (None в тестах/без URL), `redis_ping`.
- `apps/api/app/ws/hub.py` — `psubscribe("ws:*")`, `publish` → Redis или локальная доставка.
- `apps/api/app/core/ratelimit.py`, `apps/api/app/core/idempotency.py` — Redis + in-memory fallback.
- `apps/worker/worker/celery_app.py` — очереди, `beat_schedule`, `task_acks_late`.
- `apps/api/app/main.py::_metrics_poller`, `lifespan`; `apps/api/app/api/v1/health.py`.
- `apps/api/Dockerfile` — `HEALTHCHECK … /api/v1/health`.

## Связанные ADR

ADR-011, ADR-012, ADR-016.
