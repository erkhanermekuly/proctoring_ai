# WebSocket: спецификация событий

Документ комплекта поставки ТЗ §32 («WebSocket event specification»). Описывает канал реального
времени экзаменационной сессии так, как он реализован в коде:

- сервер: `apps/api/app/realtime.py` (точка подключения, аутентификация, пересылка),
  `apps/api/app/broker.py` (Redis Pub/Sub, каналы, формат сообщения), публикации — в модулях,
  перечисленных в разделе 5;
- клиент: `apps/web/src/lib/sessionSocket.ts` (подключение, повторное подключение, код 4401),
  `apps/web/src/hooks/useSessionSocket.ts`, потребители — `apps/web/src/hooks/useExamSession.ts`
  (студент) и `apps/web/src/components/monitoring/SessionPanel.tsx` (проверяющий).

REST-контракты — [contracts.md](contracts.md), схема REST — [openapi.json](openapi.json)
(WebSocket в OpenAPI не описывается). Архитектурный контекст — поток 4.5 в
[../architecture/c4.md](../architecture/c4.md) и [ADR-006](../adr/ADR-006-stateless-backend-redis.md).

**Главный принцип.** WebSocket — канал уведомлений, а не источник истины. Каждое сообщение
отражает изменение, уже зафиксированное в MySQL (публикация — после `commit`), доставка — «не
более одного раза» без повтора пропущенного, поэтому клиент восстанавливает состояние через REST
(раздел 7).

## 1. Точка подключения

| Параметр | Значение |
|---|---|
| URL | `wss://<хост>/api/v1/ws/sessions/{session_id}`; `ws://` — только при локальной разработке без TLS |
| Протокол | WebSocket (RFC 6455), текстовые кадры с JSON в UTF-8; подпротоколы не используются |
| Шлюз | nginx, `location /api/v1/ws/` (`apps/web/nginx/app.conf`): заголовки `Upgrade`/`Connection`, `proxy_read_timeout` и `proxy_send_timeout` 75 с — сервер пишет в сокет не реже раза в 15 с (раздел 5.1), поэтому простаивающее соединение шлюз не закрывает |
| Область | одно соединение — одна сессия (попытка) и одна аудитория: `student` или `review` |
| Кто подключается | студент — к своей сессии; проверяющий — к выбранной в мониторе сессии. Канала уровня экзамена нет: список сессий экзамена клиент проверяющего опрашивает по REST (раздел 7.3) |
| Токен | только в первом сообщении, не в URL и не в cookie (адрес с токеном попал бы в журналы) |

Штатный клиент студента открывает сокет только пока попытка идёт (`IN_PROGRESS`, `TEMP_OFFLINE`);
сервер же принимает подключение владельца сессии в любом её статусе. Клиент проверяющего держит
сокет, пока в мониторе выбрана сессия.

## 2. Аутентификация и выбор аудитории

```mermaid
sequenceDiagram
    autonumber
    participant C as Клиент sessionSocket.ts
    participant GW as Шлюз nginx
    participant API as API realtime.py
    participant DB as MySQL
    participant R as Redis
    C->>GW: GET /api/v1/ws/sessions/{id}, Upgrade: websocket
    GW->>API: проксирование соединения
    API-->>C: 101 Switching Protocols (соединение принято)
    C->>API: {"type": "auth", "access_token": "..."} — первое сообщение, не позже 10 с
    API->>API: подпись, срок и тип JWT (access), denylist jti
    API->>DB: пользователь, организация, token_version, права, сессия в организации
    alt владелец сессии
        API-->>C: auth.ok, audience student
        API-->>C: exam.time_sync (статус и дедлайн попытки)
        API->>R: SUBSCRIBE session:{id}:student, если процесс ещё не слушает канал
    else право proctoring.review и доступ к экзамену
        API-->>C: auth.ok, audience review
        API->>R: SUBSCRIBE session:{id}:review, если процесс ещё не слушает канал
    else любая ошибка проверки
        API-->>C: close 4401
    end
    loop пока соединение открыто
        R-->>API: сообщение канала
        API-->>C: сообщение (раздел 5)
        API-->>C: ping с server_time, если 15 с не было сообщений
        API->>API: каждые 60 с повторная проверка токена и доступа, по сроку токена close 4401
    end
```

Первое сообщение должно быть **текстовым** кадром не длиннее 8192 символов с JSON-объектом
`{"type": "auth", "access_token": "<JWT>"}`. Соединение закрывается кодом 4401, если за 10 секунд
сообщение не пришло, если пришёл бинарный кадр, неверный JSON, не объект, другой `type` или пустой
токен (`receive_auth()`).

Проверка токена (`authorize()`) повторяет проверку REST-запроса:

1. JWT HS256 с типом `access`, действующий по сроку (`app/security.py`);
2. `jti` не в denylist (logout; `app/token_denylist.py`; при недоступном Redis — локальный список
   процесса, fail-open);
3. пользователь существует и активен, организация активна, `org` и `token_version` в токене
   совпадают с БД (смена ролей, пароля, блокировка, сброс MFA делают токен недействительным);
4. учётная запись с незавершённой настройкой (временный пароль, обязательная MFA без подключения)
   не допускается (`load_principal_from_claims()` в `app/dependencies.py`);
5. сессия существует в организации пользователя.

Аудитория выбирается по порядку:

| Условие | Аудитория | Канал Redis |
|---|---|---|
| пользователь — студент этой сессии (`exam_sessions.student_id`) | `student` | `session:{id}:student` |
| иначе право `proctoring.review` и доступ к экзамену сессии: владелец, сотрудник из `exam_staff` (TEACHER или PROCTOR) или `exams.oversee` ([ADR-009](../adr/ADR-009-exam-scope-authorization.md)) | `review` | `session:{id}:review` |
| иначе | — | закрытие 4401 |

Право `proctoring.review` по умолчанию есть у ролей TEACHER, PROCTOR, ADMINISTRATOR и
EXAM_COMMITTEE (`app/bootstrap.py`). Отказ по любой причине выглядит одинаково (4401 без
пояснения): по коду нельзя отличить неверный токен от чужой сессии.

## 3. Коды закрытия

| Код | Кто закрывает | Когда | Реакция штатного клиента |
|---|---|---|---|
| 4401 | сервер | ошибка аутентификации или авторизации при подключении (раздел 2); истёк срок access-токена, которым открыто соединение (проверяется при каждой итерации цикла отправки, то есть не позднее ~15 с после `exp`); не прошла повторная проверка раз в `WS_TOKEN_RECHECK_SECONDS` (60 с): logout, смена ролей или пароля, блокировка, деактивация организации, потеря права или доступа к экзамену | после `auth.ok` или при истекающем токене (жить меньше 60 с) — одно обновление access-токена (`/auth/refresh`) и повторное подключение через 250 мс; 4401 сразу после отправки свежего токена — отказ в доступе, статус `unauthorized`, повторов нет (без «шторма» refresh); обновление отклонено — `unauthorized`, сетевая ошибка при обновлении — повтор с паузой |
| 1000 | клиент | отписка компонента (`socket.close(1000, "client closed")`) | — |
| другие (1001, 1006 и т. п.) | сеть, шлюз, перезапуск реплики API | обрыв соединения; внутренняя ошибка обработчика (сервер пишет её в журнал и завершает соединение без прикладного кода) | повторное подключение с паузой 2, 4, 8, 16, затем 30 с; после `auth.ok` счётчик пауз сбрасывается |

Других прикладных кодов сервер не использует. Протокольные ping/pong-кадры WebSocket
обрабатывает uvicorn (по умолчанию ping каждые 20 с), браузер отвечает на них автоматически.

**Плановое переподключение.** Соединение привязано к access-токену, предъявленному при
подключении (15 минут). Когда его срок истекает, сервер закрывает сокет кодом 4401, клиент
получает новый токен и подключается снова, поэтому у долгого соединения примерно раз в 15 минут
есть короткий разрыв; сообщения, опубликованные в этот момент, теряются, а клиенты перечитывают
состояние по REST (раздел 7.2).

## 4. Формат сообщений

Сообщение сервера — JSON-объект с обязательным полем `type`. Сообщения каналов имеют единый
конверт (`publish_session_event()` в `app/broker.py`):

```json
{"type": "session.status", "session_id": "3f0c…", "payload": {"status": "COMPLETED", "server_deadline": "2026-09-29T09:40:00Z"}}
```

- `session_id` — сессия канала; `payload` — объект, поля которого описаны в разделе 5.
- Служебные `auth.ok` и `ping` передают поля на верхнем уровне, без `payload`.
- Даты — ISO 8601 в UTC с суффиксом `Z` (`iso_z()`), возможны микросекунды:
  `2026-09-29T09:15:02.481233Z`. Время для синхронизации часов — только серверное.
- Статусы и коды — строковые значения перечислений `apps/api/app/models.py` (`SessionStatus`,
  `IncidentStatus` и др.).
- Клиент обязан игнорировать неизвестные `type` и лишние поля: новые сообщения и поля добавляются
  без смены версии протокола. Версионирования сообщений и номеров последовательности нет.
- Сырые данные inference, кадры, аудио и ссылки на медиа по WebSocket не передаются (ТЗ §24);
  студенту не передаются риск и инциденты (чтобы не подстраивать поведение под оценку).

## 5. Сообщения сервера

### 5.1. Служебные сообщения соединения (не через Redis)

| `type` | Аудитория | Когда | Поля |
|---|---|---|---|
| `auth.ok` | обе | сразу после успешной аутентификации | `session_id`, `audience` (`student` / `review`), `server_time` |
| `exam.time_sync` | студент | сразу после `auth.ok` | `payload`: `server_time`, `server_deadline` (или `null`, если попытка не начата), `status` — статус сессии на момент подключения |
| `ping` | обе | если 15 с (`PING_INTERVAL_SECONDS`) не было сообщений канала | `server_time` |

```json
{"type": "auth.ok", "session_id": "3f0c…", "audience": "student", "server_time": "2026-09-29T09:15:02.481233Z"}
{"type": "exam.time_sync", "session_id": "3f0c…", "payload": {"server_time": "2026-09-29T09:15:02.483015Z", "server_deadline": "2026-09-29T10:45:00Z", "status": "IN_PROGRESS"}}
{"type": "ping", "server_time": "2026-09-29T09:15:17.490120Z"}
```

Клиент по `server_time` из `auth.ok`, `ping` и `exam.time_sync` перепривязывает часы прокторинга
(`syncServerClock()` в `apps/web/src/proctoring/clock.ts`); `exam.time_sync` дополнительно
перепривязывает таймер попытки к `server_deadline`. Сервер после аутентификации входящие
сообщения не читает, поэтому ответ на `ping` не нужен.

### 5.2. Канал студента `session:{id}:student`

| `type` | Когда публикуется (модуль) | `payload` |
|---|---|---|
| `session.status` | сдача `POST …/submit` (`session_api.py`); автосдача по дедлайну, завершение по офлайн-политике, закрытие окна экзамена (`maintenance.py`); завершение проктором (`proctor_control_api.py`); возврат из `TEMP_OFFLINE` при autosave (`session_answers_api.py`) и приёме событий (`proctoring_api.py`); административное возобновление (`session_reopen_api.py`) | `status`, `server_deadline` (`null` при закрытии окна не начатой попытки) |
| `exam.time_sync` | старт попытки `POST …/start` (`session_lifecycle_api.py`); доходит до уже открытых сокетов студента | `server_time`, `server_deadline`, `status` (`IN_PROGRESS`) |
| `session.terminated` | завершение проктором; завершение worker'ом по офлайн-политике `TERMINATE` | `reason` — обоснование проктора или код `OFFLINE_POLICY` |
| `session.notice` | пакет событий содержал технические события (`proctoring_api.py`); проверяющий отклонил снимок личности во время идущей попытки (`identity_api.py`) | `code`: `TECHNICAL_EVENTS` (+ `events` — отсортированный список типов `CAMERA_LOST`, `MIC_LOST`, `NETWORK_LOST`) или `IDENTITY_RECAPTURE_REQUIRED` |
| `proctor.message` | проктор отправил сообщение `POST /sessions/{id}/messages` (`proctor_control_api.py`) | `id`, `body`, `created_at` |

```json
{"type": "session.terminated", "session_id": "3f0c…", "payload": {"reason": "OFFLINE_POLICY"}}
{"type": "session.notice", "session_id": "3f0c…", "payload": {"code": "TECHNICAL_EVENTS", "events": ["CAMERA_LOST"]}}
{"type": "session.notice", "session_id": "3f0c…", "payload": {"code": "IDENTITY_RECAPTURE_REQUIRED"}}
{"type": "proctor.message", "session_id": "3f0c…", "payload": {"id": "9a1e…", "body": "Пожалуйста, верните камеру в прежнее положение.", "created_at": "2026-09-29T09:20:11.004512Z"}}
```

Смысл для студента: `TECHNICAL_EVENTS` — технический сбой, а не нарушение;
`IDENTITY_RECAPTURE_REQUIRED` — нужен новый снимок `PUT /sessions/{id}/identity-check`;
сообщение проктора подтверждается через REST `POST /me/sessions/{id}/messages/{mid}/ack`.
При `session.status` с `COMPLETED`/`TERMINATED` и при `session.terminated` клиент перечитывает
попытку `GET /sessions/{id}` и показывает сохранённый результат.

### 5.3. Канал проверяющих `session:{id}:review`

| `type` | Когда публикуется (модуль) | `payload` |
|---|---|---|
| `session.status` | всё, что и студенту (5.2), а также: старт попытки (`session_lifecycle_api.py`); переход в `TEMP_OFFLINE` (`maintenance.py`); возврат из `TEMP_OFFLINE` по heartbeat (`session_runtime_api.py`) | `status`, `server_deadline` |
| `session.terminated` | как у студента | `reason` |
| `sensor.status` | heartbeat, в котором изменилось хотя бы одно из полей `camera`, `microphone`, `screen`, `ai`, `ai_engine`, `fullscreen`, `visible` (изменение одного `fps` сообщения не вызывает; `session_runtime_api.py`) | `sensors` — переданные клиентом поля (`camera`, `microphone`, `screen`, `ai`: `active`, `inactive`, `not_required`, `starting`, `unavailable`, `stopped`, `disabled`; `ai_engine`: `mediapipe` / `shape-detection`; `fps`; `fullscreen`, `visible`), `updated_at` |
| `risk.updated` | принят пакет с новыми событиями (`proctoring_api.py`) | `score` (0–1), `profile`, `rule_version`, `factors` (`event_type` или `combination`, `strength`, `contribution`, `window_contribution`), `technical_events` — [../ai/model-cards.md](../ai/model-cards.md), раздел 8 |
| `incident.created`, `incident.updated` | события сгруппированы в новый или существующий инцидент (`proctoring_api.py`); проктор создал ручной инцидент (`incident_api.py`, `kind = MANUAL`, `primary_event_type = PROCTOR_MANUAL`) | `incident_id`, `status`, `severity` (`low`, `medium`, `high`, `technical`), `primary_event_type`, `kind` (`AUTO`, `MANUAL`, `TECHNICAL`) |
| `incident.reviewed` | решение проверяющего `POST` или `PATCH /incidents/{id}/review` (`incident_api.py`); идемпотентный повтор не публикуется | `incident_id`, `status` — решение `CONFIRMED` / `REJECTED` / `INCONCLUSIVE` |
| `incident.escalated` | эскалация `POST /incidents/{id}/escalate` (`incident_api.py`) | `incident_id`, `to` (`TEACHER` / `COMMITTEE`), `escalated_at` |
| `incident.appealed` | студент подал апелляцию (`appeals_api.py`) | `incident_id`, `status` (`APPEALED`), `appeal_id` |
| `incident.resolved` | решение по апелляции (`appeals_service.py`) | `incident_id`, `status` (`RESOLVED`), `decision` (`UPHELD` / `OVERTURNED`) |
| `identity.captured` | загружен снимок проверки личности, в том числе пересъёмка (`identity_api.py`) | `check_id`, `recapture` (bool) |
| `identity.reviewed` | решение по снимку (`identity_api.py`) | `check_id`, `status` (`VERIFIED` / `REJECTED`) |
| `proctor.message` | отправлено сообщение студенту | `id`, `created_at`, `sender_id` (текст не дублируется: его читают через REST) |
| `proctor.message.acknowledged` | студент впервые подтвердил прочтение (`proctor_control_api.py`) | `id`, `acknowledged_at` |

```json
{"type": "risk.updated", "session_id": "3f0c…", "payload": {"score": 0.2031, "profile": "BALANCED", "rule_version": "risk-rules-v2", "factors": [{"event_type": "PHONE_DETECTED", "strength": 0.81, "contribution": 0.162, "window_contribution": 0.405}, {"event_type": "TAB_HIDDEN", "strength": 1.0, "contribution": 0.0411, "window_contribution": 0.0}], "technical_events": []}}
{"type": "incident.created", "session_id": "3f0c…", "payload": {"incident_id": "c77d…", "status": "NEEDS_REVIEW", "severity": "high", "primary_event_type": "PHONE_DETECTED", "kind": "AUTO"}}
{"type": "sensor.status", "session_id": "3f0c…", "payload": {"sensors": {"camera": "active", "microphone": "active", "screen": "active", "ai": "active", "ai_engine": "mediapipe", "fps": 4.0, "fullscreen": false, "visible": true}, "updated_at": "2026-09-29T09:21:40.120045Z"}}
{"type": "incident.escalated", "session_id": "3f0c…", "payload": {"incident_id": "c77d…", "to": "COMMITTEE", "escalated_at": "2026-09-29T09:30:02.551873Z"}}
```

Клиент проверяющего использует сообщения как сигнал перечитать данные панели через REST
(`SessionPanel.tsx`): `risk.updated` — риск и ленту событий, `incident.*` — инциденты и список
evidence (не чаще раза в 20 с: его выдача аудируется), `session.status`/`session.terminated` и
`sensor.status` — строку сессии в мониторе, `proctor.message*` — переписку, `identity.*` — снимки.

### 5.4. Соответствие ТЗ §18

Все события WebSocket из ТЗ §18 реализованы: `session.status`, `sensor.status`, `risk.updated`,
`incident.created`, `incident.reviewed`, `proctor.message`, `exam.time_sync`,
`session.terminated`. Дополнительно: `auth.ok`, `ping`, `session.notice`, `incident.updated`,
`incident.escalated`, `incident.appealed`, `incident.resolved`, `identity.captured`,
`identity.reviewed`, `proctor.message.acknowledged`.

## 6. Сообщения клиента

| `type` | Когда | Поля |
|---|---|---|
| `auth` | первое и единственное прикладное сообщение после открытия соединения | `access_token` — текущий access-токен из памяти вкладки |

Других сообщений клиента протокол не предусматривает: после `auth` сервер входящие кадры не
читает. Действия (подтверждение сообщения проктора, ответы, события) выполняются только через
REST — там же проверяются права, лимиты и идемпотентность.

## 7. Порядок, гарантии доставки и восстановление состояния

### 7.1. Гарантии

- **Публикация после фиксации.** Все сообщения каналов публикуются после `commit` транзакции:
  получив сообщение, клиент увидит то же состояние через REST.
- **Не более одного раза.** Redis Pub/Sub не хранит сообщения. Сообщение теряется, если сокет в
  этот момент не подключён (обрыв сети, плановое переподключение по сроку токена, промежуток между
  `auth.ok` и подпиской на канал), если Redis недоступен (публикация пропускается с предупреждением
  в журнале) или если очередь сокета переполнена (256 сообщений, вытесняются самые старые).
  Повторной доставки, подтверждений и чтения «с позиции» нет.
- **Порядок.** Сообщения одного обработчика публикуются последовательно и приходят в этом
  порядке (например, `session.terminated`, затем `session.status`). Между разными запросами,
  репликами API и worker'ом общего порядка нет, номеров последовательности нет — клиент сверяет
  сообщение с текущим состоянием и при сомнении перечитывает его через REST.
- **Дубликаты по смыслу.** Одно и то же состояние может прийти несколькими путями (например,
  `session.terminated` и следом `session.status` с `TERMINATED`, или статус из WebSocket и из
  ответа heartbeat); обработка должна быть идемпотентной — так, штатный клиент студента не
  добавляет сообщение проктора с уже известным `id`.

### 7.2. Восстановление у студента

| Механизм | Что восстанавливает |
|---|---|
| `POST /sessions/{id}/heartbeat` каждые 10 с | `status`, `server_time`, `server_deadline` (ответ `LifecycleResponse`) — статус и таймер без WebSocket |
| `GET /sessions/{id}/sync-state` по событию браузера `online` | `status`, `server_time`, `server_deadline`, `last_confirmed_event_sequence`, `answer_versions` — очередь событий и версии ответов |
| `GET /sessions/{id}` при завершении попытки (по `session.status` или ответу 409 на heartbeat) | сохранённый результат |
| `GET /me/sessions/{id}/messages`, `GET /me/sessions/{id}/identity-status` при открытии панели сообщений | сообщения проктора и требование пересъёмки |

### 7.3. Восстановление у проверяющего

| Механизм | Что восстанавливает |
|---|---|
| `GET /exams/{id}/sessions` каждые 15 с (`pages/Monitoring.tsx`) | статусы, датчики, риск, число открытых инцидентов всех сессий экзамена |
| `GET /proctor/live` каждые 15 с (`components/monitoring/LiveOverview.tsx`) | сводка «Идут сейчас» по доступным экзаменам |
| `GET /incidents` каждые 20 с (`components/monitoring/QueuePanel.tsx`) | очередь review |
| REST-запросы панели сессии при её выборе и по каждому сообщению | риск, лента событий, инциденты, evidence, переписка, снимки личности |

## 8. Лимиты и параметры

| Параметр | Значение | Где |
|---|---|---|
| Ожидание первого сообщения | 10 с | `AUTH_TIMEOUT_SECONDS`, `app/realtime.py` |
| Размер первого сообщения | ≤ 8192 символа | `MAX_AUTH_MESSAGE_BYTES` |
| `ping` при отсутствии сообщений | 15 с | `PING_INTERVAL_SECONDS` |
| Повторная проверка токена и доступа | 60 с | `WS_TOKEN_RECHECK_SECONDS` (переменная окружения API) |
| Срок жизни соединения без переподключения | до `exp` access-токена (15 мин) | `ACCESS_TOKEN_MINUTES` |
| Очередь сообщений сокета | 256, при переполнении вытесняются старые | `LOCAL_QUEUE_SIZE`, `app/broker.py` |
| Подписки Redis | одно соединение подписки на процесс API, канал подписывается при первом слушателе и отписывается после последнего | `RedisBroker` |
| Переподключение читателя Redis | пауза 0,5 → 10 с | `MAX_BACKOFF_SECONDS` |
| Таймаут шлюза | 75 с на чтение и запись | `apps/web/nginx/app.conf` |
| Повторное подключение клиента | 2, 4, 8, 16, 30 с; после 4401 — через 250 мс после обновления токена | `MAX_BACKOFF_MS`, `apps/web/src/lib/sessionSocket.ts` |
| Лимиты частоты | к WebSocket не применяются (`RateLimitMiddleware` обрабатывает только HTTP) | `app/rate_limit.py` |

Наблюдаемость: метрики `proctoring_ws_connections`, `proctoring_ws_connections_opened_total`,
`proctoring_ws_subscriptions{audience}` (`app/metrics.py`); запись журнала
`WS /api/v1/ws/sessions/{session_id} closed` с признаком `accepted`, длительностью и
`correlation_id` (`app/middleware.py`); идентификатор сессии в шаблоне маршрута не
раскрывается.

## 9. Безопасность

- Токен передаётся только в теле первого сообщения; соединение без действительного токена не
  получает ни одного прикладного сообщения.
- Cookie для WebSocket не используются, поэтому межсайтовый перехват соединения (CSWSH) не даёт
  доступа; `Origin` сервер не проверяет.
- Каналы разделены по аудитории: студент получает только служебные сообщения своей попытки,
  проверяющий — только сессии экзаменов в своей области; права перепроверяются каждые 60 с.
- В сообщениях нет медиа и ссылок на медиа, а из персональных данных — только идентификаторы и
  тексты, которые пишет проктор (сообщение студенту, причина завершения); ФИО, e-mail и
  подробности проверяющий читает через REST с проверкой прав и аудитом.

### 7.2. Восстановление после переподключения

Сервер не повторяет сообщения, поэтому при каждом повторном `auth.ok` (не при первом
подключении) клиенты перечитывают состояние по REST (`apps/web/src/hooks/useReconnectEffect.ts`):

- **студент** — сразу получает `exam.time_sync` (статус и дедлайн; при `COMPLETED`/`TERMINATED`
  попытка перезагружается), а панель сообщений перечитывает сообщения проктора и статус
  пересъёмки (`GET /me/sessions/{id}/messages`, `…/identity-status`) по событию окна
  `socket.reconnected`;
- **проверяющий** — панель выбранной сессии перечитывает риск, инциденты, evidence, сообщения,
  проверки личности и ленту событий; строка сессии в мониторе обновляется опросом (15 с).

Анализ угроз — [../security/threat-model.md](../security/threat-model.md), раздел 4.8.

## 10. Ограничения (не реализовано)

- Нет повтора пропущенных сообщений, идентификаторов сообщений и чтения с позиции: после
  переподключения состояние восстанавливается только через REST (раздел 7).
- Нет канала уровня экзамена: монитор экзамена опрашивает REST раз в 15 с, WebSocket открыт только
  для выбранной сессии.
- Соединение закрывается при истечении access-токена (раз в ≤ 15 минут) — короткий плановый разрыв.
  Пропущенное за время разрыва клиенты восстанавливают сами (раздел 7.2).
- Лимита числа соединений на пользователя и лимита частоты подключений нет.
- Прикладных сообщений от клиента, кроме `auth`, нет (чат студента с проктором не реализован).
