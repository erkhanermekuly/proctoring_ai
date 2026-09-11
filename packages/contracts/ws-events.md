# Спецификация WebSocket событий (ТЗ §18)

Базовый путь: `/api/v1/ws`. Транспорт — WebSocket (WSS в production). WebRTC не используется для событий; при необходимости live-просмотра он согласуется отдельно (ТЗ §6.1).

## Подключение и аутентификация

| Канал | URL | Кто | Что получает |
|---|---|---|---|
| Сессия студента | `/api/v1/ws/sessions/{session_id}` | владелец сессии | `session.status`, `sensor.status` (ack), `proctor.message`, `exam.time_sync`, `session.terminated` |
| Консоль проктора | `/api/v1/ws/proctor?exam_id={exam_id}` | Proctor / Teacher / Admin / Committee с правом `proctor:live` | все события по сессиям экзамена |

Первое сообщение клиента после открытия соединения — аутентификация (токен не передаётся в query, чтобы не попадать в логи):

```json
{"type": "auth", "token": "<access JWT>"}
```

Сервер отвечает `{"type": "auth.ok", "data": {"user_id": "...", "server_time": "..."}}` либо закрывает соединение с кодом `4401`. Сообщения до `auth.ok` игнорируются. Соединение без аутентификации закрывается через 10 секунд.

## Конверт сообщения (сервер → клиент)

```json
{
  "type": "risk.updated",
  "ts": "2026-09-09T10:15:30.123456Z",
  "correlation_id": "c0a8…",
  "session_id": "…",
  "exam_id": "…",
  "data": { }
}
```

`ts` — серверное время UTC (источник истины, ТЗ §11). WebSocket никогда не передаёт сырые inference-данные каждого кадра (ТЗ §24): только события, статусы и агрегаты.

## Типы событий

| type | Направление | data |
|---|---|---|
| `session.status` | S→C | `{status, previous_status, reason?, deadline_at?, server_time}` |
| `sensor.status` | C→S, S→C | `{camera, mic, screen_share, network, fullscreen, ai_backend, ai_fps, ai_fallback, quality:{lighting,blur,fps}}` — значения `ok|degraded|lost|off|unknown` |
| `risk.updated` | S→C (канал экзамена `/ws/proctor`) | `{score, level, academic_score, technical_score, top_factors:[{signal, event_type, count, severity_sum, contribution}], profile_version, rule_version, final?}` — формула OpenProctorAI `max(min(100, n·20), min(100, Σseverity·5))/100`, накопительно за сессию (ADR-022); `profile_version = "openproctor-risk-2.0"`, `rule_version = "openproctor-severity-1"` |
| `session.verdict` | S→C (канал экзамена `/ws/proctor`) | `{verdict, verdict_override, override_at, reason: "recompute"\|"override"}` — авто-вердикт `passed\|failed\|suspicious\|warning\|violation` и решение человека `passed\|annulled` (ADR-022); студенту не отправляется |
| `incident.created` | S→C (проктор) | `{incident_id, type, severity, status, started_at, ended_at, factors, is_technical, evidence_pending}` |
| `incident.reviewed` | S→C (проктор, преподаватель) | `{incident_id, decision, reviewer_id, comment, reviewed_at}` |
| `proctor.message` | S→C (студент), C→S (проктор через REST) | `{message_id, kind: "warning"\|"info", text, locale, sender_role}` |
| `exam.time_sync` | S→C | `{server_time, deadline_at, remaining_seconds, drift_ms?}` — отправляется каждые 30 с и по запросу `{"type":"time.request"}` |
| `session.terminated` | S→C | `{reason, terminated_by, terminated_at}` |

Дополнительные служебные сообщения: `ping`/`pong` (каждые 20 с), `error` `{code, message}`.

## Клиент → сервер (кроме `auth`)

| type | data |
|---|---|
| `sensor.status` | как выше; сервер сохраняет `sensor_status` сессии и рассылает прокторам |
| `time.request` | `{}` → ответ `exam.time_sync` |
| `heartbeat` | `{seq, last_event_seq, client_time}` → ответ `heartbeat.ack` `{server_time, acked_event_seq}`; REST `/sessions/{id}/heartbeat` эквивалентен |

## Масштабирование

Рассылка между репликами API выполняется через Redis Pub/Sub: каналы `ws:exam:{exam_id}` и `ws:session:{session_id}` (ADR-006). Сообщение публикуется один раз сервисом-инициатором; каждая реплика доставляет его своим локальным соединениям.

## Live-наблюдение (ТЗ §6, §9; ADR-021)

Сигналинг идёт через сокет сессии `/api/v1/ws/sessions/{id}`: студент подключён как владелец, проктор с
`proctor:live` — как наблюдатель. Сервер проверяет роль отправителя, ставит `from_role`, проверяет политику
(`privacy.live_video_allowed`, экран — только при `privacy.screen_monitoring`) и ретранслирует сообщение
всем в канале сессии. Каждый просмотр адресуется `viewer_id`, который выбирает клиент проктора.

| Тип | Направление | `data` |
|---|---|---|
| `live.request` | проктор → студент | `{viewer_id, camera: bool, screen: bool, mode: "webrtc"\|"frames", viewer_name}` (имя ставит сервер) |
| `live.offer` | студент → проктор | `{viewer_id, sdp, streams: {camera?: stream_id, screen?: stream_id}}` |
| `live.answer` | проктор → студент | `{viewer_id, sdp}` |
| `live.ice` | в обе стороны | `{viewer_id, candidate}` |
| `live.frame` | студент → проктор | `{viewer_id, kind: "camera"\|"screen", jpeg: base64}` — запасной канал, если P2P не установился |
| `live.stop` | проктор → студент | `{viewer_id}`; сервер шлёт его сам, если сокет проктора закрылся |
| `live.denied` | сервер или студент → проктор | `{viewer_id, reason}` |

