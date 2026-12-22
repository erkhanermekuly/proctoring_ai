# Жизненные циклы: сессия, инцидент, апелляция

Документ описывает автоматы состояний так, как они реализованы в коде, и сопоставляет их с
ТЗ §35:

- Session lifecycle: `CREATED → SYSTEM_CHECK → IDENTITY_CHECK → READY → IN_PROGRESS → TEMP_OFFLINE →
  SUBMITTING → COMPLETED / TERMINATED`;
- Incident lifecycle: `NEW → AUTO_GROUPED → NEEDS_REVIEW → CONFIRMED / REJECTED / INCONCLUSIVE →
  APPEALED → RESOLVED`.

Перечисления состояний — `apps/api/app/models.py` (`SessionStatus`, `IncidentStatus`,
`AppealStatus`, `EvidenceStatus`, `IdentityCheckStatus`, `ExamStatus`, `GradingStatus`).
Связанные документы: [c4.md](c4.md) (потоки данных), [data-model.md](data-model.md) (таблицы),
[ADR-003](../adr/ADR-003-human-in-the-loop.md) (решение всегда за человеком).

Условные обозначения: «студент» — владелец сессии с правом `sessions.self`; «проверяющий» —
пользователь с правом `proctoring.review` в области экзамена (ADR-009); «worker» — фоновый процесс
`python -m app.maintenance --loop` (`apps/api/app/maintenance.py`), цикл раз в 60 с.

## 1. Экзаменационная сессия (`exam_sessions.status`)

```mermaid
stateDiagram-v2
    direction LR
    [*] --> CREATED: POST /sessions
    CREATED --> SYSTEM_CHECK: POST /sessions/{id}/system-check
    SYSTEM_CHECK --> SYSTEM_CHECK: проверка не пройдена, повтор
    SYSTEM_CHECK --> IDENTITY_CHECK: пройдена, requires_identity_check
    SYSTEM_CHECK --> READY: пройдена, проверка личности не нужна
    IDENTITY_CHECK --> READY: PUT /sessions/{id}/identity-check
    READY --> IDENTITY_CHECK: проверяющий отклонил снимок (REJECTED)
    READY --> IN_PROGRESS: POST /sessions/{id}/start
    IN_PROGRESS --> TEMP_OFFLINE: worker, нет heartbeat более 45 с
    TEMP_OFFLINE --> IN_PROGRESS: первый запрос клиента после восстановления связи
    IN_PROGRESS --> SUBMITTING: POST /sessions/{id}/submit
    TEMP_OFFLINE --> SUBMITTING: worker после дедлайна, при PAUSE после окна экзамена
    IN_PROGRESS --> SUBMITTING: worker, server_deadline + grace истёк
    SUBMITTING --> COMPLETED: автооценивание в той же транзакции
    TEMP_OFFLINE --> TERMINATED: worker, offline_action = TERMINATE
    IN_PROGRESS --> TERMINATED: POST /sessions/{id}/terminate
    READY --> TERMINATED: worker WINDOW_CLOSED или проктор
    COMPLETED --> IN_PROGRESS: POST /sessions/{id}/reopen, административно
    TERMINATED --> IN_PROGRESS: POST /sessions/{id}/reopen, административно
    COMPLETED --> [*]
    TERMINATED --> [*]
```

На диаграмме не показаны (чтобы не перегружать её) переходы в `TERMINATED` из `CREATED`,
`SYSTEM_CHECK`, `IDENTITY_CHECK` (те же триггеры, что и из `READY`) и из `TEMP_OFFLINE`/`SUBMITTING`
по решению проктора — они перечислены в таблице.

### Переходы и их инициаторы

| Из | В | Триггер | Условия и проверки | Аудит / realtime |
|---|---|---|---|---|
| — | `CREATED` | студент: `POST /sessions {assignment_id}` (`app/session_api.py`) | назначение студента (блокировка строки `exam_assignments`), экзамен `PUBLISHED`, `starts_at ≤ now < ends_at`, нет незавершённой попытки (`SESSION_ALREADY_OPEN`), попытки не исчерпаны; фиксируется `policy_snapshot` (ADR-007) и случайная выборка вопросов | `session.created` |
| `CREATED`, `SYSTEM_CHECK` | `SYSTEM_CHECK` → `IDENTITY_CHECK` / `READY` | студент: `POST /sessions/{id}/system-check` (`app/session_lifecycle_api.py`) | предварительно обязательно согласие `POST /sessions/{id}/consent` с текущей `consent_version` (иначе 409 `CONSENT_REQUIRED`); итог `passed` вычисляет сервер по требованиям снимка (камера, микрофон, экран, браузер, сеть, производительность); не пройдено — сессия остаётся в `SYSTEM_CHECK`, проверку можно повторить; каждая попытка — строка `system_checks` | согласие — `session.consent_accepted` |
| `IDENTITY_CHECK` | `READY` | студент: `PUT /sessions/{id}/identity-check` (тело — JPEG/PNG) (`app/identity_api.py`) | размер ≤ 2 МБ, SHA-256 и сигнатура файла; снимок в закрытом хранилище; решение принимает человек позже | `session.identity_captured`; проверяющим `identity.captured` |
| `READY` | `IDENTITY_CHECK` | проверяющий (`identity.review`): `POST /sessions/{id}/identity-checks/{check_id}/review {decision: REJECTED}` | только до старта; если сессия уже идёт, статус не меняется, студенту уходит `session.notice IDENTITY_RECAPTURE_REQUIRED` и разрешается повторная съёмка | `identity.reviewed` |
| `READY` | `IDENTITY_CHECK` | сервер при `POST /sessions/{id}/start` (`app/session_lifecycle_api.py`) | только `HYBRID_IDENTITY`: допуск старше `HYBRID_ADMISSION_MINUTES`; ответ 409 `IDENTITY_CHECK_REQUIRED`, `reason: ADMISSION_EXPIRED` | `identity.admission_expired`; обоим каналам `session.status` |
| `READY` | `IN_PROGRESS` | студент: `POST /sessions/{id}/start` (`app/session_lifecycle_api.py`) | экзамен `PUBLISHED` и открыт; `server_deadline = min(now + duration + extra, ends_at + extra)` (`session_deadline()` в `app/session_rules.py`, `extra` — приспособление из снимка); повторный вызов для идущей сессии возвращает её состояние (идемпотентно); из `IDENTITY_CHECK` — 409 `IDENTITY_CHECK_REQUIRED` | `session.started`; проверяющим `session.status`, студенту `exam.time_sync` ([../api/websocket.md](../api/websocket.md)) |
| `IN_PROGRESS` | `TEMP_OFFLINE` | worker `mark_offline_sessions` | `last_heartbeat_at` старше 45 с (`HEARTBEAT_OFFLINE_AFTER_SECONDS`); условный `UPDATE`, чтобы не затереть heartbeat, пришедший после выборки. Потеря сети — техническое состояние, не нарушение (ТЗ §23) | `session.temp_offline` (системный); проверяющим `session.status` |
| `TEMP_OFFLINE` | `IN_PROGRESS` | студент: первый запрос после восстановления связи — `POST …/heartbeat` (`app/session_runtime_api.py`), `PATCH …/answers` или загрузка файла ответа (`app/session_answers_api.py`), `POST …/events` (`app/proctoring_api.py`), `POST …/submit` (перед сдачей) | `resume_after_offline()` (`app/session_rules.py`) под блокировкой строки сессии, до проверки дедлайна и до обновления `last_heartbeat_at`. При `offline_action = PAUSE` `server_deadline` сдвигается на время без связи (`now − last_heartbeat_at`), но не дальше `exams.ends_at + extra`; при `CONTINUE`/`TERMINATE` дедлайн не меняется | `session.resumed {offline_seconds, deadline_extended_seconds, server_deadline}`; `session.status`: после heartbeat — проверяющим (студент получает дедлайн в ответе), после autosave и пакета событий — обоим каналам; при смене датчиков — `sensor.status` |
| `IN_PROGRESS`, `TEMP_OFFLINE` | `SUBMITTING` → `COMPLETED` | студент: `POST /sessions/{id}/submit` (`app/session_api.py`) | сначала возобновление из `TEMP_OFFLINE` (при PAUSE — с продлением дедлайна); `submitted_at` — серверное время; опоздание после дедлайна фиксируется (`late_by_seconds`); автооценивание (`app/grading.py`) в той же транзакции; повтор для уже завершённой сессии возвращает 200 с текущим состоянием | `session.submitted` (с баллами); обоим каналам `session.status` |
| `IN_PROGRESS`, `TEMP_OFFLINE` | `SUBMITTING` → `COMPLETED` | worker `finalize_expired_sessions` | `server_deadline + SUBMISSION_GRACE_SECONDS` (60 с) в прошлом; `TEMP_OFFLINE` с `offline_action = PAUSE` по дедлайну не закрывается — только когда прошли `exams.ends_at + extra` и grace; `submitted_at = server_deadline`; каждая сессия — отдельная короткая транзакция, оценивание в savepoint (`app/session_finalize.py`): ошибка оценивания одной сессии не мешает её закрыть (`PENDING_MANUAL`) | `session.auto_submitted`; обоим каналам `session.status` |
| `TEMP_OFFLINE` | `TERMINATED` | worker `apply_offline_policy` | в снимке `offline_action = TERMINATE` и тишина дольше `offline_terminate_minutes`; `termination_reason = OFFLINE_POLICY`; ответы оцениваются | `session.terminated`; обоим каналам `session.terminated`, `session.status` |
| `CREATED` … `READY` | `TERMINATED` | worker `close_stale_sessions` | окно экзамена (`exams.ends_at`) закрыто, а попытка не начата; `termination_reason = WINDOW_CLOSED` | `session.window_closed` |
| любой незавершённый (`CREATED` … `SUBMITTING`) | `TERMINATED` | проктор/преподаватель (`proctoring.control`, область экзамена): `POST /sessions/{id}/terminate {reason}` (`app/proctor_control_api.py`) | обоснование обязательно; начатая попытка оценивается; `terminated_by`, `termination_reason` | `session.terminated`; обоим каналам `session.terminated`, `session.status` |
| `COMPLETED`, `TERMINATED` | `IN_PROGRESS` | административная процедура (ТЗ §11): `POST /sessions/{id}/reopen {reason ≥ 10 символов, minutes 1–600}` (`app/session_reopen_api.py`), право `exams.manage` и управление экзаменом (владелец, сотрудник `TEACHER`, `exams.oversee`; сотрудник-проктор — 403) | только последняя попытка назначения и нет другой незавершённой (иначе 409 `SESSION_NOT_REOPENABLE`, при более новой попытке `reason = NEWER_ATTEMPT`); `server_deadline = now + minutes` (решение администратора, окном экзамена не ограничено); `submitted_at`, баллы, `grading_status`, `terminated_by`, `termination_reason` очищаются; при следующей сдаче попытка оценивается заново, ручные оценки снова ожидают проверки | `session.reopened` (`old_values`: статус, время сдачи, дедлайн, баллы, `grading_status`, `terminated_by`, `termination_reason`; `new_values`: дедлайн, `minutes`, `reason`); обоим каналам `session.status` |

### Правила, общие для состояний

- **Запись ответов и событий** принимается только в `IN_PROGRESS`/`TEMP_OFFLINE`
  (`ACTIVE_SESSION_STATUSES`) и не позже `server_deadline + grace`
  (`ensure_session_accepts_writes()` в `app/session_rules.py`; ошибки 409 `SESSION_NOT_WRITABLE`,
  `SESSION_DEADLINE_PASSED`); для `TEMP_OFFLINE` с политикой PAUSE прежний дедлайн не применяется
  (время попытки стоит, дедлайн продлевается при возобновлении). Evidence принимается по статусу
  (`ensure_evidence_accepted()` в `app/evidence_rules.py`) и, если снято до сдачи, ещё 10 минут
  после `submitted_at` (`LATE_UPLOAD_WINDOW`), чтобы очередь повторов после reconnect не теряла
  клипы.
- **Незавершённые попытки** (`OPEN_SESSION_STATUSES`: `CREATED` … `SUBMITTING`) блокируют создание
  новой попытки и архивирование экзамена.
- **`SUBMITTING`** — транзитное состояние внутри одной транзакции (сдача, автосдача): снаружи оно
  практически не наблюдается; повторный submit принимает и его.
- **Содержимое вопросов** отдаётся студенту только в `IN_PROGRESS`/`TEMP_OFFLINE`
  (`GET /sessions/{id}`).
- **Длительный offline** (ТЗ §23), `offline_action` в политике и снимке: `CONTINUE` (по
  умолчанию: сессия ждёт в `TEMP_OFFLINE`, время идёт, дедлайн не продлевается), `PAUSE` (время
  попытки не идёт, пока она в `TEMP_OFFLINE`: при возобновлении дедлайн продлевается на время без
  связи в пределах окна экзамена; без возврата попытку закрывает worker после окна) и `TERMINATE`
  (завершение после `offline_terminate_minutes`). Клиент получает `offline_action` в блоке
  `proctoring` сессии; перед автоматической сдачей он запрашивает у сервера актуальный дедлайн
  (немедленный heartbeat), а при PAUSE ждёт сеть без ограничения времени.
- **Причина завершения** хранится в `termination_reason` (текст проктора или код `OFFLINE_POLICY` /
  `WINDOW_CLOSED`), автор — в `terminated_by`; вместе со статусом последней проверки личности
  они выводятся в отчёте по сессии (`GET /reports/sessions/{id}`: `termination_reason`,
  `terminated_by_name`, `identity_status`) и в CSV-выгрузке экзамена.
- **После `COMPLETED`/`TERMINATED`** изменение ответов невозможно без административной процедуры:
  возобновление попытки (`POST /sessions/{id}/reopen`, обоснование и аудит) возвращает её в
  `IN_PROGRESS` с новым сроком, ответы меняет сам студент (каждая версия — в `answer_revisions`).
  Ручное оценивание открытых ответов (`PATCH /sessions/{id}/answers/{question_id}/grade`,
  `exams.grade`) меняет баллы, но не ответы; `grading_status`: `PENDING_MANUAL` → `GRADED`.

## 2. Инцидент (`proctoring_incidents.status`)

```mermaid
stateDiagram-v2
    [*] --> NEW: пакет событий, группировка
    NEW --> AUTO_GROUPED: технические события
    NEW --> NEEDS_REVIEW: академические события
    [*] --> NEEDS_REVIEW: ручной инцидент проктора
    AUTO_GROUPED --> AUTO_GROUPED: новые технические события в окне 15 с
    NEEDS_REVIEW --> NEEDS_REVIEW: новые события в окне 15 с
    NEEDS_REVIEW --> CONFIRMED: review
    NEEDS_REVIEW --> REJECTED: review
    NEEDS_REVIEW --> INCONCLUSIVE: review
    INCONCLUSIVE --> CONFIRMED: повторный review
    INCONCLUSIVE --> REJECTED: повторный review
    INCONCLUSIVE --> INCONCLUSIVE: повторный review
    CONFIRMED --> APPEALED: апелляция студента
    APPEALED --> RESOLVED: решение комиссии UPHELD или OVERTURNED
    REJECTED --> [*]
    RESOLVED --> [*]
    CONFIRMED --> [*]
    AUTO_GROUPED --> [*]
```

### Переходы и их инициаторы

| Из | В | Триггер | Условия | Аудит / realtime (канал проверяющих) |
|---|---|---|---|---|
| — | `NEW` → `AUTO_GROUPED` / `NEEDS_REVIEW` | приём пакета событий `POST /sessions/{id}/events` (`app/proctoring_api.py` → `group_events_into_incidents()` в `app/incidents.py`) | событие объединяется с открытым инцидентом сессии того же вида (технический/академический), если интервалы пересекаются с зазором ≤ 15 с (`GROUPING_GAP`); иначе создаётся новый инцидент. `NEW` существует только в памяти до записи — в БД инцидент попадает уже `AUTO_GROUPED` (вид `TECHNICAL`) или `NEEDS_REVIEW` (вид `AUTO`). Серьёзность, заголовок и `primary_event_type` следуют самому серьёзному событию | `incident.created` / `incident.updated` |
| — | `NEEDS_REVIEW` | проктор (`proctoring.control`): `POST /sessions/{id}/incidents {title, severity, note}` (`app/incident_api.py`) | сессия начата; создаётся серверное событие `PROCTOR_MANUAL` (отрицательный `sequence_number`) и инцидент вида `MANUAL`; с автоматическими не объединяется | `incident.created_manually`; `incident.created` |
| `NEEDS_REVIEW`, `INCONCLUSIVE` | `CONFIRMED` / `REJECTED` / `INCONCLUSIVE` | проверяющий: `POST /incidents/{id}/review {decision, rationale, idempotency_key}` | обоснование ≥ 10 символов; решение — отдельная неизменяемая строка `incident_reviews` с `previous_status`; исходные события не меняются; повтор с тем же ключом возвращает прежнее решение; технические инциденты не рассматриваются (409 `INCIDENT_NOT_REVIEWABLE`) | `incident.reviewed` |
| `NEW`, `AUTO_GROUPED`, `NEEDS_REVIEW`, `INCONCLUSIVE` | тот же / `NEEDS_REVIEW` | проктор/преподаватель (`proctoring.control`): `POST /incidents/{id}/escalate {to: TEACHER|COMMITTEE, note}` | эскалация фиксирует адресата (`escalated_to`), статус не меняется, кроме `NEW`/`AUTO_GROUPED` → `NEEDS_REVIEW`; технические инциденты не эскалируются | `incident.escalated` |
| `CONFIRMED` | `APPEALED` | студент: `POST /incidents/{id}/appeal {rationale}` (`app/appeals_api.py`) | только собственная сессия в `COMPLETED`/`TERMINATED`; одна апелляция на инцидент (409 `APPEAL_EXISTS`); создаётся строка `appeals` (`OPEN`) | `incident.appealed` |
| `APPEALED` | `RESOLVED` | комиссия (`appeals.resolve`: `EXAM_COMMITTEE`, `ADMINISTRATOR`): `POST /appeals/{id}/resolve` или `POST /incidents/{id}/resolve` `{decision: UPHELD|OVERTURNED, rationale}` | разделение обязанностей: разрешить апелляцию не может тот, кто подтвердил инцидент (409 `SEPARATION_OF_DUTIES`); решение — строка `incident_reviews` (`previous_status = APPEALED`) и `appeals.status` | `incident.appeal_resolved`; `incident.resolved` |

### Правила

- **Технические события** (`CAMERA_LOST`, `MIC_LOST`, `NETWORK_LOST`, `IDENTITY_UNAVAILABLE`; `severity = technical` в
  `app/event_catalog.py`) образуют инциденты вида `TECHNICAL`, которые остаются в `AUTO_GROUPED`:
  их видно проверяющему, но подтвердить как нарушение нельзя (ТЗ §1, §23).
- **Объединение** выполняется только с открытыми инцидентами (`NEW`, `AUTO_GROUPED`, `NEEDS_REVIEW`)
  видов `AUTO`/`TECHNICAL`; после решения review новые события открывают новый инцидент.
- **Ни одно решение не меняет баллы автоматически.** Подтверждённый инцидент — основание для
  дальнейшего регламентного решения людей, а не автоматического аннулирования (ТЗ §3, ADR-003).
- **Legal hold для retention** (`app/evidence_retention.py`): при инцидентах `CONFIRMED`/`APPEALED`
  evidence сессии не удаляется; после `RESOLVED` с решением `UPHELD` — хранится ещё `retention_days`
  политики после решения; решения `OVERTURNED`/`REJECTED` удержание снимают. Снимки проверки личности
  удерживаются только пока инцидент сессии в `APPEALED`.
- **Студент видит** только инциденты `CONFIRMED`/`APPEALED`/`RESOLVED` своей завершённой сессии —
  без событий, AI-метрик и риск-оценки (`GET /me/sessions/{id}/incidents`).

Соответствие ТЗ §35: реализованы все состояния. `NEW` — транзитное; `AUTO_GROUPED` используется как
конечное состояние технических инцидентов; ручные инциденты минуют `NEW`/`AUTO_GROUPED`.

## 3. Апелляция (`appeals.status`)

```mermaid
stateDiagram-v2
    direction LR
    [*] --> OPEN: POST /incidents/{id}/appeal
    OPEN --> UPHELD: resolve, решение оставлено в силе
    OPEN --> OVERTURNED: resolve, решение отменено
    UPHELD --> [*]
    OVERTURNED --> [*]
```

Апелляция и инцидент меняются согласованно в одной транзакции:

| Шаг | `appeals.status` | `proctoring_incidents.status` | Запись решения |
|---|---|---|---|
| Проверяющий подтвердил инцидент | — | `CONFIRMED` | `incident_reviews.decision = CONFIRMED` |
| Студент подал апелляцию | `OPEN` | `APPEALED` | текст — `appeals.rationale` |
| Комиссия приняла решение | `UPHELD` / `OVERTURNED` | `RESOLVED` | `incident_reviews.decision = UPHELD/OVERTURNED`, `appeals.resolution_rationale` |

Студент видит статус и обоснование решения (`GET /me/appeals`, `GET /me/sessions/{id}/incidents`);
комиссия — очередь `GET /appeals?status&exam_id` и карточку с инцидентом, историей решений и
ссылками на evidence (`GET /appeals/{id}`).

## 4. Вспомогательные автоматы

### Evidence (`evidence_artifacts.status`)

```mermaid
stateDiagram-v2
    direction LR
    [*] --> PENDING: POST /sessions/{id}/evidence
    PENDING --> AVAILABLE: PUT .../content, размер и SHA-256 совпали
    PENDING --> DELETED: worker, PENDING дольше 24 ч или срок истёк
    AVAILABLE --> DELETED: worker, expires_at и нет legal hold
    DELETED --> [*]
```

### Проверка личности (`identity_checks.status`)

```mermaid
stateDiagram-v2
    direction LR
    [*] --> PENDING: запись строки до загрузки объекта
    PENDING --> CAPTURED: объект записан, сессия ожидала снимок
    CAPTURED --> VERIFIED: review проверяющего
    CAPTURED --> REJECTED: review проверяющего
    PENDING --> [*]: worker удаляет незавершённую загрузку старше 1 ч
```

Статус `PENDING` (`IdentityCheckStatus.PENDING`) — служебный: строка записана до загрузки
объекта; в списке снимков для проверяющих, в мониторе и в отчёте по попытке её нет, рассмотреть её
нельзя. Удаление снимка по retention ставит `deleted_at`, статус и решение сохраняются.
Решение по снимку принимается один раз (повторный review — 409 `IDENTITY_ALREADY_REVIEWED`).

### Экзамен (`exams.status`)

`DRAFT` → `PUBLISHED` (`POST /exams/{id}/publish`, экзамен готов к публикации) → `ARCHIVED`
(`POST /exams/{id}/archive`, нет незавершённых попыток; из `DRAFT` тоже). Изменение настроек —
только в `DRAFT` (409 `EXAM_NOT_EDITABLE`).

### Refresh-токен (`refresh_tokens`)

Выдан → использован (`used_at`, `replaced_by_id` — при ротации) или отозван (`revoked_at` — logout,
повторное использование уже использованного токена отзывает всю семью `family_id`) или истёк
(`expires_at`). Строки, истёкшие более суток назад, удаляет worker (`refresh_tokens_purged`,
`app/token_retention.py`). Подробнее — [ADR-010](../adr/ADR-010-refresh-token-cookie.md).

## 5. Не реализовано / отличия от ТЗ

- Автоматических переходов по результатам AI нет и не планируется: статусы инцидентов после
  группировки меняет только человек (ADR-003).
- Повторное открытие решённого инцидента (`REJECTED`/`RESOLVED` → review) не предусмотрено: новые
  данные образуют новый инцидент.
- Правка ответа сотрудником за студента не предусмотрена: административная процедура ТЗ §11 —
  возобновление попытки (`POST /sessions/{id}/reopen`), после которого ответ меняет сам студент.
