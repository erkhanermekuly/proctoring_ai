# ADR-012: WebSocket — аутентификация первым сообщением и рассылка через Redis Pub/Sub

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §6.1, §9, §11, §18, §23, §24, §25 |

## Контекст

Realtime-события §18 (`session.status, sensor.status, risk.updated, incident.created, incident.reviewed, proctor.message, exam.time_sync, session.terminated`) должны доставляться студенту и прокторам при нескольких репликах API (§24). Токены не должны попадать в логи (§25), а браузерный `WebSocket` API не позволяет задать заголовок `Authorization`. WebSocket не должен передавать сырые inference-данные каждого кадра (§24). Таймер экзамена основан на серверном дедлайне (§11, §23).

## Решение

### Маршруты
- `/api/v1/ws/sessions/{session_id}` — канал сессии: владелец (студент) или наблюдатель с `proctor:live` в той же организации.
- `/api/v1/ws/proctor?exam_id=…` — консоль проктора: `proctor:live | incidents:review | monitoring:read`; с `exam_id` — подписка на экзамен, без — на канал организации.

### Аутентификация
Соединение принимается (`accept`), затем клиент обязан в течение `WS_AUTH_TIMEOUT_SECONDS=10` прислать `{"type":"auth","token":"<access JWT>"}`. Токен проверяется как `type=access`, пользователь загружается из БД, проверяются `is_active`, владение сессией/права и организация. Ответ `auth.ok` (`user_id`, `server_time`, `role: owner|observer` или `channels`). Ошибки — закрытие с кодами **4401** (нет/невалидный токен, таймаут), **4403** (нет прав), **4404** (сессия/экзамен не найдены); внутренняя ошибка — **1011**. Токен никогда не передаётся в query string и не логируется.

### Каналы и fan-out
Три вида каналов Redis Pub/Sub: `ws:session:{session_id}`, `ws:exam:{exam_id}`, `ws:org:{organization_id}`. Каждая реплика при старте делает `PSUBSCRIBE ws:*` и доставляет полученные сообщения своим локальным сокетам (`WsHub._deliver`). Публикация (`publish_event`) — один раз инициатором: в канал сессии (студент), в канал экзамена (прокторы) и — для `incident.created` и `session.terminated` — в канал организации (дежурный без выбранного экзамена). Celery worker публикует синхронно через `publish_event_sync` (тот же Redis). Без Redis hub работает локально (dev/tests, одна реплика).

### Конверт и служебные сообщения
Все сообщения сервера — единый конверт `{type, ts, correlation_id, session_id, exam_id, data}`; `ts` — серверное UTC. Клиент → сервер: `ping`/`pong` (каждые 20 с), `time.request` → `exam.time_sync`, `heartbeat {seq, last_event_seq, client_time}` → `heartbeat.ack {server_time, acked_event_seq, status, deadline_at, remaining_seconds}` (только владелец; при `TEMP_OFFLINE` восстанавливает `IN_PROGRESS` и публикует `session.status reason=reconnected`), `sensor.status` (только владелец; сохраняется в `exam_sessions.sensor_status` и ретранслируется в `ws:exam`). Неизвестный тип → `error {code: unknown_message}`. Сервер сам шлёт `exam.time_sync` каждые `TIME_SYNC_INTERVAL_SECONDS=30` и сразу после `auth.ok`.

### Ограничения полезной нагрузки
Через WS идут только события, статусы и агрегаты риска (`risk.updated` с `top_factors`), никакие кадры/landmarks/эмбеддинги (§24). Ingestion событий и autosave выполняются пакетно по REST (`POST /sessions/{id}/events`, `PATCH /sessions/{id}/answers`), heartbeat дублируется REST-endpoint'ом (`POST /sessions/{id}/heartbeat`) для клиентов с заблокированным WS.

## Причина

Auth первым сообщением — единственный способ не светить токен в URL/логах прокси при стандартном браузерном API; Redis Pub/Sub — минимальная инфраструктура для fan-out между stateless-репликами (ADR-006) без sticky sessions; три уровня каналов позволяют одному сообщению дойти до студента, прокторов экзамена и дежурных организации без дублирования логики.

Альтернативы: ticket в query (`create_ws_ticket` есть в `security.py` как резерв для сред, где первое сообщение невозможно, TTL 2 мин); Socket.IO/Centrifugo (отклонены — лишняя зависимость для пилота); WebRTC для live-видео — согласуется отдельно (§6.1).

## Последствия

**Положительные:** масштабирование WS-слоя добавлением реплик; корректный серверный таймер у студента даже при дрейфе часов; прокторы получают события любого пода.

**Отрицательные / риски и меры:** Pub/Sub без гарантии доставки → после reconnect клиент запрашивает `time.request` и перечитывает `GET /proctor/live`/карточку сессии по REST; массовая рассылка через `PSUBSCRIBE ws:*` означает, что каждая реплика получает все сообщения кластера — для профиля Large выделяется отдельный realtime-tier (§24) и шардирование каналов по `exam_id` (новый ADR).

## Ссылки на код

- `apps/api/app/ws/routes.py` — `_authenticate`, `session_socket`, `proctor_socket`, `_time_sync`, коды закрытия.
- `apps/api/app/ws/hub.py` — `channel_session/channel_exam/channel_org`, `envelope`, `WsHub.start/publish/_listen/_deliver/join/leave`, метрика `ws_connections{channel}`.
- `apps/api/app/ws/publish.py` — `publish_event`, `publish_event_sync`.
- `apps/api/app/services/session_runtime.py` — `process_heartbeat`, `update_sensor_status`.
- `apps/api/app/core/config.py` — `ws_auth_timeout_seconds=10`, `time_sync_interval_seconds=30`, `heartbeat_interval_seconds=10`, `heartbeat_offline_after_seconds=30`.
- `packages/contracts/ws-events.md`, `packages/contracts/src/index.ts::WsEnvelope`, `WsServerEventType`.
- `apps/web/src/shared/api/ws.ts` — клиент (auth первым сообщением, ping/pong, backoff).

## Связанные ADR

ADR-006, ADR-011, ADR-018.


## Дополнение: порядок доставки статусов

Redis Pub/Sub и опрос listener'а не гарантируют порядок доставки относительно REST-ответов: клиент может получить `session.status=READY` уже после успешного `POST /sessions/{id}/start`. Поэтому клиент применяет статусы монотонно по lifecycle (§35): устаревший статус не откатывает более поздний (`apps/web/src/features/student/exam/statusOrder.ts`). Это выявлено E2E-сценарием полного цикла экзамена.
