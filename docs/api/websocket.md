# WebSocket API (ТЗ §18; `packages/contracts/ws-events.md`, `apps/api/app/ws/`)

Базовый путь `/api/v1/ws` (`VITE_WS_BASE_URL`), в production — `wss://`. Архитектура — [ADR-012](../adr/ADR-012-websocket-auth-pubsub.md). Типы — `WsServerEventType`, `WsEnvelope` в `@proctoring/contracts`.

## Маршруты

| URL | Кто | Подписка | Получает |
|---|---|---|---|
| `/api/v1/ws/sessions/{session_id}` | владелец сессии (`role: owner`) или пользователь с `proctor:live` той же организации (`role: observer`) | `ws:session:{id}` | `session.status`, `sensor.status` (ack), `proctor.message`, `exam.time_sync`, `session.terminated`, `heartbeat.ack`, `pong`, `error` |
| `/api/v1/ws/proctor?exam_id={exam_id}` | `proctor:live` \| `incidents:review` \| `monitoring:read` | `ws:exam:{exam_id}`; без `exam_id` — `ws:org:{organization_id}` (только `incident.created`, `session.terminated`) | все события сессий экзамена: `session.status`, `sensor.status`, `risk.updated`, `incident.created`, `incident.reviewed`, `session.terminated` |

## Подключение и аутентификация

1. Клиент открывает соединение; сервер сразу `accept`.
2. В течение **10 с** (`WS_AUTH_TIMEOUT_SECONDS`) клиент отправляет:

```json
{"type": "auth", "token": "<access JWT>"}
```

3. Ответ при успехе (сессия студента):

```json
{"type": "auth.ok", "ts": "2026-09-09T10:15:30.123456Z", "correlation_id": "3f2a…", "session_id": "0d1e…", "exam_id": "7b9c…",
 "data": {"user_id": "a1b2…", "server_time": "2026-09-09T10:15:30.123456Z", "role": "owner"}}
```

   и сразу за ним `exam.time_sync`. Для консоли проктора: `"data": {"user_id": "…", "server_time": "…", "channels": ["ws:exam:7b9c…"]}`.

4. Ошибки — закрытие соединения с кодом:

| Код | Причина (`reason`) |
|---|---|
| `4401` | `auth timeout` / `auth required` / `invalid token` (истёк, неверный тип, подпись) |
| `4403` | `forbidden` — нет прав на сессию/консоль |
| `4404` | `not found` — сессия/экзамен не найдены или в другой организации |
| `1011` | внутренняя ошибка сервера |

Сообщения до `auth.ok` игнорируются; токен **никогда** не передаётся в query string.

## Конверт сервер → клиент

```json
{
  "type": "risk.updated",
  "ts": "2026-09-09T10:16:02.001000Z",
  "correlation_id": "c0a8f3d1…",
  "session_id": "0d1e…",
  "exam_id": "7b9c…",
  "data": { }
}
```

`ts` — серверное UTC; `correlation_id` совпадает с REST-запросом, породившим событие (для сопоставления с логами и аудитом).

## Сообщения сервер → клиент

### `session.status`
```json
{"type": "session.status", "session_id": "0d1e…", "exam_id": "7b9c…", "ts": "…",
 "data": {"status": "IN_PROGRESS", "previous_status": "TEMP_OFFLINE", "reason": "reconnected",
          "deadline_at": "2026-09-09T11:00:00Z", "server_time": "2026-09-09T10:16:02Z"}}
```
Отправляется при каждом переходе lifecycle (§35). `reason`: `started`, `reconnected`, `offline`, `submitted`, `deadline`, `terminated`, …

### `sensor.status` (ретрансляция прокторам)
```json
{"type": "sensor.status", "session_id": "0d1e…", "exam_id": "7b9c…", "ts": "…",
 "data": {"camera": "ok", "mic": "ok", "screen_share": "lost", "network": "degraded", "fullscreen": "ok",
          "ai_backend": "wasm", "ai_fps": 3.5, "ai_fallback": true,
          "quality": {"lighting": 0.62, "blur": 0.18, "fps": 3.5}, "updated_at": "2026-09-09T10:16:01Z"}}
```
Значения — `ok | degraded | lost | off | unknown`; `ai_backend` — `webgpu | wasm | cpu | off | unknown`.

### `risk.updated`
```json
{"type": "risk.updated", "session_id": "0d1e…", "exam_id": "7b9c…", "ts": "…",
 "data": {"score": 0.63, "level": "medium", "academic_score": 0.63, "technical_score": 0.0,
          "top_factors": [{"signal": "phone", "contribution": 0.63, "s": 1.0, "q": 0.9, "w": 0.7, "event_ids": ["e1"]}],
          "profile_version": "balanced-1.0.0", "rule_version": "rules-1.0.0"}}
```

### `incident.created`
```json
{"type": "incident.created", "session_id": "0d1e…", "exam_id": "7b9c…", "ts": "…",
 "data": {"incident_id": "9f8e…", "type": "PHONE_DETECTED", "severity": "high", "status": "NEEDS_REVIEW",
          "started_at": "2026-09-09T10:15:30Z", "ended_at": "2026-09-09T10:15:33Z",
          "factors": {"PHONE_DETECTED": 1}, "is_technical": false, "evidence_pending": true}}
```
Публикуется также в `ws:org:{organization_id}` (дежурные без выбранного экзамена).

### `incident.reviewed`
```json
{"type": "incident.reviewed", "session_id": "0d1e…", "exam_id": "7b9c…", "ts": "…",
 "data": {"incident_id": "9f8e…", "decision": "REJECTED", "reviewer_id": "p1…", "comment": "Калькулятор, разрешён правилами", "reviewed_at": "…"}}
```

### `proctor.message` (студенту)
```json
{"type": "proctor.message", "session_id": "0d1e…", "exam_id": "7b9c…", "ts": "…",
 "data": {"message_id": "m1…", "kind": "warning", "text": "Пожалуйста, вернитесь в полноэкранный режим.", "locale": "ru", "sender_role": "proctor"}}
```
Отправляется проктором через REST (`proctor.py`, `MessageIn {kind, text | template, locale}`); тексты — нейтральные шаблоны (§27).

### `exam.time_sync`
```json
{"type": "exam.time_sync", "session_id": "0d1e…", "exam_id": "7b9c…", "ts": "…",
 "data": {"server_time": "2026-09-09T10:16:00Z", "deadline_at": "2026-09-09T11:00:00Z", "remaining_seconds": 2640, "status": "IN_PROGRESS"}}
```
Каждые 30 с (`TIME_SYNC_INTERVAL_SECONDS`), сразу после `auth.ok` и по запросу `time.request`. Таймер клиента строится от `deadline_at` и `server_time` (§11, §23).

### `session.terminated`
```json
{"type": "session.terminated", "session_id": "0d1e…", "exam_id": "7b9c…", "ts": "…",
 "data": {"reason": "Нарушение правил подтверждено проктором", "terminated_by": "p1…", "terminated_at": "…"}}
```

### Служебные
- `heartbeat.ack`: `{"server_time", "acked_event_seq", "seq", "status", "deadline_at", "remaining_seconds", "client_time"}`.
- `pong`: `{}`.
- `error`: `{"code": "unknown_message", "message": "<type>"}`.

## Сообщения клиент → сервер

| Сообщение | Кто | Пример | Обработка |
|---|---|---|---|
| `auth` | все | `{"type":"auth","token":"…"}` | см. выше |
| `ping` | все | `{"type":"ping"}` (каждые 20 с) | `pong` |
| `time.request` | сессия | `{"type":"time.request","data":{}}` | `exam.time_sync` |
| `heartbeat` | владелец сессии | `{"type":"heartbeat","data":{"seq":17,"last_event_seq":42,"client_time":"2026-09-09T10:16:00.500Z"}}` | `process_heartbeat`: `last_heartbeat_at`, `TEMP_OFFLINE → IN_PROGRESS` (+ `session.status reason=reconnected`, метрика `reconnects_total`), ответ `heartbeat.ack`. Эквивалент `POST /sessions/{id}/heartbeat` |
| `sensor.status` | владелец сессии | `{"type":"sensor.status","data":{"camera":"ok","mic":"ok","screen_share":"ok","network":"ok","fullscreen":"ok","ai_backend":"webgpu","ai_fps":8,"ai_fallback":false,"quality":{"lighting":0.8,"blur":0.1,"fps":8}}}` | `update_sensor_status`: сохраняет в `exam_sessions.sensor_status`, учитывает первый `ai_fallback`, публикует в `ws:exam` |

Наблюдатель (`role: observer`) на канале сессии может отправлять только `ping` и `time.request`; консоль проктора — только `ping` (действия проктора выполняются через REST и приходят всем как события).

## Рекомендации клиенту (`apps/web/src/shared/api/ws.ts`)

- Переподключение с exponential backoff и jitter; после reconnect — `time.request` и перечитывание состояния по REST (Pub/Sub не хранит пропущенные сообщения).
- При `4401` — обновить access token (`POST /auth/refresh`) и подключиться заново; при `4403/4404` — не повторять.
- Не отправлять по WS сырые данные inference (§24): события — батчами по REST.
- Heartbeat каждые ~10 с (`HEARTBEAT_INTERVAL_SECONDS`); отсутствие > 30 с переводит сессию в `TEMP_OFFLINE` (watchdog worker).
