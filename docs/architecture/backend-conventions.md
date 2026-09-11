# Конвенции бэкенда (apps/api)

Источник требований — ТЗ (`ТЗ_Система_онлайн_прокторинга_AI_полная_версия.pdf`). Ниже — правила, которым следует весь код `apps/api`.

## Структура

| Путь | Назначение |
|---|---|
| `app/core/` | конфигурация, БД, безопасность, RBAC, аудит, middleware, метрики, Redis, rate limiting, идемпотентность, state machines, storage (MinIO) |
| `app/models/` | SQLAlchemy-модели (ТЗ §20). **Заморожены**: новые таблицы/колонки только при крайней необходимости с пометкой в отчёте |
| `app/schemas/` | Pydantic-схемы запросов/ответов (по одному модулю на домен) |
| `app/services/` | бизнес-логика (по одному модулю на домен). Роутеры тонкие |
| `app/api/v1/<domain>.py` | роутеры; уже подключены в `router.py` (менять `router.py` не нужно) |
| `app/ws/` | WebSocket hub/маршруты; публикация событий через `app.ws.publish.publish_event` |
| `tests/` | pytest; фикстуры из `conftest.py` (не менять), SQLite in-memory, demo-данные из `app/bootstrap.py` |
| `../worker/worker/tasks/` | Celery-задачи (sync SQLAlchemy через `worker.db.session_scope`) |

## Обязательные правила

1. **Backend — граница доверия** (ТЗ §4). Никогда не брать `organization_id`, `user_id`, `role` из тела запроса. Только `CurrentUser` (`app/api/deps.py`) и фильтрация по `user.organization_id`.
2. **RBAC**: `Depends(require(Perm.X))`; permissions — `app/core/rbac.py` (`Perm`). Проверка владения (студент видит только свои сессии; преподаватель — свои экзамены/курсы либо любые в организации при наличии `results:read` и т.п.) — в сервисе.
3. **Аудит**: любое действие, влияющее на результат экзамена, review, evidence, биометрию, настройки, права — `await write_audit(db, action="domain.action", object_type=..., object_id=..., actor_id=user.id, actor_role=user.primary_role, organization_id=user.organization_id, old_values=..., new_values=..., ip=user.ip, user_agent=user.user_agent)`.
4. **Время**: только `app.core.time.utcnow()`; поля `datetime` — UTC. Сервер — источник истины (дедлайн, timestamps ревизий).
5. **State machines**: переходы через `assert_transition("session"|"incident", current, target)` (`app/core/states.py`), затем публикация `session.status`.
6. **Идемпотентность**: критические POST принимают `Idempotency-Key`/`client_event_id`/`idempotency_key`; повторный запрос возвращает тот же результат (`app/core/idempotency.py` или уникальные ключи в БД).
7. **Ошибки**: `AppError`-наследники из `app/core/errors.py` (`NotFound`, `Forbidden`, `Conflict`, `InvalidTransition`, `ValidationFailed`). Формат ответа единый.
8. **WebSocket**: `await publish_event("incident.created", data, session_id=..., exam_id=...)`; типы событий — только из `packages/contracts/ws-events.md`.
9. **Rate limiting**: `await check_rate_limit("events"|"upload"|"admin"|"auth", key)` в соответствующих роутерах.
10. **Метрики**: инкрементировать счётчики из `app/core/metrics.py` (events_total, incidents_total, evidence_upload_failures, camera_lost_total, autosave_latency…).
11. **Логи**: `get_logger(__name__)`; никаких PII/токенов в логах.
12. **Тесты**: каждый роутер покрывается тестами в `tests/test_<domain>.py` через фикстуры `client`, `student_headers`, `teacher_headers`, `proctor_headers`, `committee_headers`, `admin_headers` (admin с MFA). Все тесты должны проходить: `uv run pytest -q`.
13. **Lint**: `uv run ruff check app` без ошибок.
14. **Локализация**: пользовательские сообщения об ошибках — по-русски, нейтрально, без обвинений (ТЗ §27).

## Контракты между доменами

- `app.services.sessions` (Exam Core) экспортирует:
  - `async def get_session_for_user(db, session_id, user) -> ExamSession` (проверка владения/прав),
  - `async def submit_session(db, session, *, actor_id: str | None, reason: str, auto: bool = False) -> ExamSession` (IN_PROGRESS/TEMP_OFFLINE → SUBMITTING → COMPLETED, автогрейдинг, аудит, WS),
  - `async def terminate_session(db, session, *, actor_id: str | None, reason: str) -> ExamSession`.
- `app.services.session_runtime` (Proctoring) — heartbeat, sensor status, TEMP_OFFLINE/reconnect, watchdog offline/deadline (использует `submit_session`/`terminate_session`).
- `app.services.risk` (Proctoring) экспортирует `async def recompute_session_risk(db, session_id) -> SessionRisk` и `async def ingest_events(...)`.
- `app.services.media` (Proctoring) экспортирует `presign_upload`, `complete_upload`, `presign_download` (аудит просмотра), `apply_retention`.
- `app.core.storage.storage` — единый клиент MinIO для всех доменов (evidence, exports, avatars, temp).
- Демо-данные — `app/bootstrap.py` (`seed_demo`), пользователи: `admin@example.edu` (MFA), `teacher@example.edu`, `proctor@example.edu`, `committee@example.edu`, `student@example.edu`, `student2@…`, `student3@…`; пароль `Demo-Pass-123!`.

## Каталоги контрактов

- `packages/contracts/events.json` — event_type, severity, category, family (ТЗ §34);
- `packages/contracts/states.json` — lifecycle (ТЗ §35);
- `packages/contracts/ws-events.md` — WebSocket;
- `packages/risk-engine/profiles.json` + `python/risk_engine` — Risk Engine (ТЗ §15), используется сервером через `from risk_engine import RiskEngine, load_profile, profile_from_dict, RiskEvent`.
