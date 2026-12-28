# Контракты API и клиентских модулей

Документ фиксирует контракты между `apps/api`, `apps/web` и инфраструктурой после
ревью 2026-09-29. Все изменения API синхронно отражаются здесь и в OpenAPI (`/docs`).

## Общие правила

- Префикс REST: `/api/v1`. Все даты — UTC в формате ISO 8601 с суффиксом `Z`
  (`2026-09-29T04:59:50Z`). Клиент не интерпретирует строки без часового пояса.
- Клиент считает время по `server_time`/`server_deadline` из ответов API, а не по
  локальным часам: `deadline_local = now_local + (server_deadline - server_time)`.
- Идемпотентные операции принимают `idempotency_key` (8–64 символа).
- Ошибки: `{"detail": "..."}` или `{"detail": {"code": "...", ...}}`.
  Коды, которые обрабатывает клиент:
  - `ANSWER_VERSION_CONFLICT` (409) — `current_version` содержит серверную версию ответа.
  - `EVENT_SEQUENCE_CONFLICT` (409) — `last_confirmed_sequence` содержит последний
    подтверждённый номер; клиент перенумеровывает очередь начиная с `last + 1`.
  - `SESSION_DEADLINE_PASSED` (409) — дедлайн (с учётом grace) истёк.
  - `IDENTITY_CHECK_REQUIRED` (409) — сессия ожидает проверку личности.
  - `EXAM_NOT_STARTED` (409) — попытка открыть сессию до `starts_at`.
  - `SESSION_ALREADY_OPEN` (409) — есть незавершённая попытка, `session_id` в detail.
  - `EVENT_TIMESTAMP_OUT_OF_RANGE` (422) — `started_at` события вне допустимого окна.
- Заголовок `X-Correlation-Id`: `[A-Za-z0-9._-]{1,64}`, иначе сервер генерирует свой.

## Аутентификация

`POST /auth/login` `{organization_slug, email, password}` → `TokenResponse`
```json
{"access_token": "...", "token_type": "bearer", "expires_in": 900,
 "setup_required": null, "access_expires_at": "...Z", "refresh_expires_at": "...Z"}
```
либо (MFA включена) `{mfa_required: true, mfa_token, mfa_expires_at, expires_in}` — см. F1.
**Refresh-токена в JSON нет** (с фазы B): он только в cookie `proctoring_refresh`
(`HttpOnly; SameSite=Strict; Path=/api/v1/auth; Secure` вне development). Рядом ставится
маркер `proctoring_session=1` (`Path=/; SameSite=Strict`, **не** HttpOnly, без секрета): SPA
вызывает refresh при загрузке только если маркер есть. Браузерный клиент не сохраняет токены
в `localStorage`/`sessionStorage`: access-токен живёт только в памяти вкладки.
`expires_in` — секунды жизни access-токена от момента ответа: клиент планирует обновление
по нему, а не по абсолютному `access_expires_at` (часы ПК бывают сбиты).
`setup_required` — `PASSWORD_CHANGE_REQUIRED` | `MFA_ENROLLMENT_REQUIRED` | `null`.

`POST /auth/refresh` — тело `{refresh_token}` (≤ 2048 символов; для API-клиентов) **или**
cookie. При cookie обязателен заголовок `X-Requested-With: XMLHttpRequest` (CSRF). Ответ как у
login, новый refresh-токен — только в Set-Cookie. Повторное использование refresh-токена
отзывает всю семью. Параллельные вызовы с одним токеном: успешен ровно один. 401 очищает
cookie и маркер. Клиент сериализует обновление между вкладками через `navigator.locks`
(`proctoring-token-refresh`). Refresh отклоняется, если пользователь заблокирован, организация
отключена или сменилась `token_version`.

`POST /auth/logout` — тело или cookie; отзывает семью и (по заголовку `Authorization`)
access-токен, очищает cookie и маркер, 204.

`GET /auth/me` → `UserResponse {id, organization_id, email, full_name, status,
roles:[{id, code, name}], permissions: [..коды..], created_at, must_change_password,
mfa_enabled, mfa_required, groups:[{id,name}], last_login_at}`.

Rate limit логина: `LOGIN_RATE_LIMIT_PER_MINUTE` (10) попыток на пару `организация+email` и
`LOGIN_IP_RATE_LIMIT_PER_MINUTE` (120) **неудачных** попыток на IP — успешные входы кампуса
за NAT IP-лимит не расходуют (429 `RATE_LIMITED` + `Retry-After`). Реальный IP берётся из
`X-Forwarded-For` только от доверенного шлюза (`FORWARDED_ALLOW_IPS`).

## Студент

`GET /me/assignments` (`sessions.self`) →
```json
[{"id": "assignment-id", "exam": {"id","title","description","starts_at","ends_at",
  "duration_minutes","max_attempts","consent_version","requires_camera",
  "requires_microphone","requires_screen_share","requires_identity_check","status"},
  "attempts_used": 0,
  "active_session": {"id","status","server_deadline","started_at"} | null,
  "can_start": true}]
```
Вопросы в этом ответе отсутствуют.

`GET /exams/{id}` для студента: доступен только при назначении и статусе
PUBLISHED; поле `questions` пустое до `starts_at`.

`POST /sessions {assignment_id}` → `SessionResponse`. 409 `PILOT_PAUSED`, если пилот
`LOCAL_ONLY` или `HYBRID_IDENTITY` приостановлен (начатые попытки продолжаются). 409 если экзамен ещё не начался
(`starts_at`), окно закрыто, есть незавершённая попытка или попытки исчерпаны.

Жизненный цикл:
1. `POST /sessions/{id}/consent {accepted, policy_version}` → 204.
2. `POST /sessions/{id}/system-check {camera, microphone, screen_share,
   browser_supported, network_ok, performance_ok, details}` →
   `LifecycleResponse {status, server_time, server_deadline}`; статус `READY` или
   `IDENTITY_CHECK`.
3. `PUT /sessions/{id}/identity-check` — тело: JPEG (`Content-Type: image/jpeg`,
   `Content-Length` ≤ 2 МБ, заголовок `X-Content-Sha256`). Снимок сохраняется в
   закрытом MinIO, сессия → `READY`. Ответ `LifecycleResponse`.
4. `POST /sessions/{id}/start` → `LifecycleResponse` с `server_deadline`.

Профиль `HYBRID_IDENTITY` (ADR-013, версия политики `hybrid-1`): проверка личности обязательна
независимо от экзамена — `system-check` всегда ведёт в `IDENTITY_CHECK`. Маршруты шага 3 и
`identity-local` для такой попытки закрыты (403 `MEDIA_DISABLED`, 409 `POLICY_CONFLICT`). Серверная
проверка 1:1 (HYB-02):

- `POST /sessions/{id}/identity-hybrid/challenge` → `{challenge, expires_at, attempts_left}`;
  challenge одноразовый, 120 с, на сервере хранится только его SHA-256. Отказы до приёма пробы:
  409 `IDENTITY_SERVER_CHECK_UNAVAILABLE` с `reason` (`ENGINE_UNAVAILABLE`, `PAD_UNAVAILABLE`,
  `NO_APPROVED_REFERENCE`, `REFERENCE_INCOMPATIBLE`) — проба не снимается, дальше решает сотрудник;
  409 `IDENTITY_ATTEMPTS_EXHAUSTED` после 3 проб; 429 при частых запросах.
- `POST /sessions/{id}/identity-hybrid/verify`, заголовок `X-Identity-Challenge`, тело — один кадр
  JPEG/PNG (`Content-Length` обязателен, не больше `IDENTITY_CHECK_MAX_BYTES`: иначе 411/413 до
  чтения тела; на origin `LOCAL_ONLY` — 403 `MEDIA_DISABLED`). Неизвестный или чужой challenge —
  422 `IDENTITY_CHALLENGE_INVALID`, истёкший — 422 `IDENTITY_CHALLENGE_EXPIRED`; challenge
  забирается до чтения тела, повтор того же challenge возвращает прежний итог без нового решения.
  Ответ `{outcome, attempts_left, receipt_id, status}`: `VERIFIED` (→ `READY`, `receipt_id` —
  квитанция допуска), `RETRY`, `MANUAL_REVIEW` (подозрение на подмену или исчерпаны пробы),
  `UNAVAILABLE`. Сходство, порог и признаки клиенту не возвращаются; проба не сохраняется.
  Если эталон отозван или заменён, пока работала модель, итог — `UNAVAILABLE`, допуска нет.
  Эталон учитывается только с подтверждённым источником (`face_references.source`:
  `IN_PERSON` или `UNIVERSITY_REGISTRY`); эталон, снятый самим студентом, не годится.
- `GET /sessions/{id}/identity-hybrid/reference` → `{approved, registered_at, consent_version}` и
  `PUT` того же пути (право `identity.enroll`: преподаватель экзамена, администратор) — очная
  регистрация эталона, если подтверждённого в базе нет (HYB-03). Тело — JPEG/PNG, как у `verify`;
  заголовки `X-Document-Checked: true` (иначе 422 `DOCUMENT_CHECK_REQUIRED`) и `X-Face-Consent`
  (иначе 422 `FACE_CONSENT_REQUIRED`). Только на шаге проверки личности. Подтверждённый эталон не
  заменяется — 409 `FACE_ALREADY_ENROLLED`, сначала `POST /admin/users/{id}/face-reset`; снимок,
  сделанный самим студентом, заменяется, его фото удаляется. Себя — 403
  `SELF_CONFIRMATION_FORBIDDEN`. Фото не хранится, допуска регистрация не даёт.
- `GET /sessions/{id}/identity-hybrid` (право `identity.review`) — история проверок попытки:
  итог, причина, версии алгоритма и PAD, без изображений и сходства.

Личность может подтвердить и сотрудник: `POST /sessions/{id}/identity-hybrid/in-person
{document_checked: true}` (право `identity.review`, не сам студент: 403
`SELF_CONFIRMATION_FORBIDDEN`) → `READY`; вне шага проверки — 409 `SESSION_STATE_INVALID`, для
другого профиля — 409 `POLICY_CONFLICT`. `start` допускает попытку только по серверной записи допуска
этой попытки (`SERVER_1TO1` или `IN_PERSON`), иначе 409 `IDENTITY_CHECK_REQUIRED`. Допуск действует
`HYBRID_ADMISSION_MINUTES` (30 минут по умолчанию, 5–240): если `start` пришёл позже, попытка
возвращается в `IDENTITY_CHECK`, ответ — тот же 409 с `reason: "ADMISSION_EXPIRED"`. Лимит проб при
этом не сбрасывается. Уже начатую попытку срок не затрагивает. События после старта — закрытая схема `LOCAL_ONLY` с
`policy_version: "hybrid-1"`. Дополнительный тип только этой политики — `IDENTITY_UNAVAILABLE`
(`model_version: "identity-1"`, `technical`): на устройстве нет опорного шаблона или модели; для
`local-1` — 422, в пакетах `SERVER_ASSISTED` — 422 `EVENT_TYPE_UNKNOWN`.

Повторная сверка документа во время экзамена: `POST /sessions/{id}/identity-hybrid/recheck
{document_checked: true}` (право `identity.review`, не сам студент) → `{rechecked_at}`. Только
`HYBRID_IDENTITY` (иначе 409 `POLICY_CONFLICT`) и только `IN_PROGRESS` или `TEMP_OFFLINE` (иначе
409 `SESSION_STATE_INVALID`). Это не допуск: статус, `confirmation_method`, риск и инциденты не
меняются.

**Источник подтверждения личности** (`app.identity_sources`, все профили): `SERVER_VERIFIED`,
`LOCAL_DEVICE_VERIFIED`, `IN_PERSON_VERIFIED`, `REVIEWER_VERIFIED`, `REJECTED`, `MANUAL_REVIEW`,
`UNAVAILABLE`. Поля `identity_source` и `identity_verified_at` есть в строке монитора и в отчёте по
попытке; `GET /review/sessions/{id}` отдаёт `processing_profile` и `identity: {source, verified_at,
required, rechecked_at, continuity_lost_at, status}`. `identity_recheck_needed` в мониторе — идущей
попытке нужна сверка документа. `identity_status` теперь заполняется и для локальных профилей.
5. `GET /sessions/{id}` → `SessionDetailResponse` (exam с вопросами только в
   `IN_PROGRESS`/`TEMP_OFFLINE`, `answers`, `server_time`).
6. `PATCH /sessions/{id}/answers {question_id, value, expected_version,
   idempotency_key, client_timestamp}` → `{question_id, value, version,
   server_timestamp}`. Размер `value` ≤ 64 КБ JSON.
7. `POST /sessions/{id}/heartbeat` каждые 10 с → `LifecycleResponse`.
8. `GET /sessions/{id}/sync-state` → `{status, server_time, server_deadline,
   last_confirmed_event_sequence, answer_versions: {question_id: version}}`.
9. `POST /sessions/{id}/submit` → `SessionResponse` (`COMPLETED`). После
   `server_deadline + grace` (60 с) сервер сам завершает сессию (worker).

События прокторинга: `POST /sessions/{id}/events {events: [...]}` ≤ 200 шт.
```json
{"sequence_number": 1, "event_type": "TAB_HIDDEN", "source": "browser",
 "started_at": "...Z", "ended_at": "...Z"|null, "confidence": 0.9,
 "quality_score": 0.8, "model_version": "face-v1"|null, "payload": {}}
```
`severity` вычисляет сервер по `event_type` (клиентское значение игнорируется).
`started_at` должно лежать в `[session.started_at - 5 мин, server_time + 2 мин]`.
Ответ `{accepted, last_confirmed_sequence, event_ids: {"<sequence>": "<event id>"}}`.
Клиент при старте сессии берёт `next = max(local_next, last_confirmed_event_sequence + 1)`.

Evidence: `POST /sessions/{id}/evidence` → `EvidenceResponse`; затем
`PUT /sessions/{id}/evidence/{evidence_id}/content` с телом (Content-Length =
`size_bytes`). Медиа-типы: `video/webm`, `video/mp4`, `audio/webm`, `audio/mp4`.
`trigger_event_ids` принимает серверные id событий **или** клиентские sequence number
(числовые строки, например `"12"`) этой сессии; в ответе всегда серверные id.

WebSocket `GET /ws/sessions/{id}`: первое сообщение `{"type":"auth","access_token"}`.
Студент получает `{"type":"session.status","payload":{"status","server_deadline"}}`,
`{"type":"session.notice","payload":{"code":"TECHNICAL_EVENTS"|"IDENTITY_RECAPTURE_REQUIRED"}}`,
`proctor.message`, `session.terminated`, `exam.time_sync {server_time, server_deadline, status}` и
`ping {server_time}`.
Проктор (`proctoring.review`) получает `risk.updated`, `incident.*`, `session.status`,
`sensor.status` и др. (полный список — «WebSocket (дополнения)»). Соединение закрывается
кодом 4401 при истечении токена — клиент переподключается с новым access-токеном.
Полная спецификация WebSocket-событий (ТЗ §32) — [websocket.md](websocket.md).

## Преподаватель / проктор / администратор

Доступ к экзамену внутри организации: владелец (`created_by`), сотрудник экзамена
(`POST /exams/{id}/staff {user_ids, role: "TEACHER"|"PROCTOR"}`) или обладатель
`exams.oversee` (ADMINISTRATOR, EXAM_COMMITTEE). Прочие получают 404. Управлять экзаменом
(изменение, публикация, назначения, сотрудники, оценивание, отчёты) может только владелец,
TEACHER-сотрудник или надзор; PROCTOR-сотрудник — только наблюдение (403
`EXAM_MANAGE_FORBIDDEN`), см. «Авторинг… (F2a)».

- `GET /exams` → список `ExamSummary` (без вопросов) доступных экзаменов.
- `GET /exams/{id}/sessions` (`proctoring.review` | `exams.grade` | `reports.read`) →
  `[{id, student_id, student_name, status, started_at, server_deadline,
  submitted_at, risk_score, risk_profile, open_incidents, last_heartbeat_at, proctoring_mode}]`
  (полный состав — «Мониторинг» ниже).
- `GET /incidents?status=NEEDS_REVIEW&limit=50` (`proctoring.review`) →
  `IncidentResponse[]` по доступным экзаменам.
- `GET /exams/{id}/staff` (`exams.manage` | `exams.oversee`) → `ExamStaffResponse[]`.
- `GET /question-banks`, `GET /question-banks/{id}/questions` (`questions.manage` | `exams.manage`).
- `GET /sessions/{id}/identity-checks`,
  `POST /sessions/{id}/identity-checks/{check_id}/download-url`,
  `POST /sessions/{id}/identity-checks/{check_id}/review {decision: VERIFIED|REJECTED,
  rationale}` (`identity.review`; у преподавателя этого права нет — биометрия отделена
  от результатов).
- `GET /admin/users?role=STUDENT&q=...&limit=50&offset=0` (`users.read`) →
  `{items: UserResponse[], total, limit, offset}`. Без `users.manage` (преподаватель, проктор,
  комиссия) — только активные пользователи ролей STUDENT/TEACHER/PROCTOR и без полей состояния
  учётной записи (минимизация данных, ТЗ §22); подробности — «Учётные записи (F1)».
- `GET /exams/{id}/server-time` → `{server_time}` для таймера до старта.
- Оценивание `PATCH /sessions/{id}/answers/{question_id}/grade` (`exams.grade`) доступно
  только для сессий управляемых экзаменов в статусе COMPLETED/TERMINATED (иначе 409
  `SESSION_NOT_FINISHED`).
- Возобновление завершённой попытки (административная процедура ТЗ §11)
  `POST /sessions/{id}/reopen {reason: 10–1000 символов, minutes: 1–600}` (`exams.manage` и
  управление экзаменом; сотрудник-проктор — 403) → `LifecycleResponse {status: IN_PROGRESS,
  server_time, server_deadline}`. Только последняя попытка назначения в COMPLETED/TERMINATED и без
  другой незавершённой (иначе 409 `SESSION_NOT_REOPENABLE`; при более новой попытке —
  `reason: NEWER_ATTEMPT`). Попытку, которую студент не начал (`started_at = null`: не принято
  согласие, не подтверждена личность), возобновить нельзя — 409 `SESSION_NEVER_STARTED`: иначе
  она стала бы идущей в обход этих шагов; студенту дают ещё одну попытку. `server_deadline = now + minutes` (окном экзамена не ограничен); время
  сдачи, баллы, `grading_status`, `terminated_by`, `termination_reason` очищаются; аудит
  `session.reopened` с прежними и новыми значениями и обоснованием; WS `session.status` обоим
  каналам. При следующей сдаче попытка оценивается заново, ручные оценки выставляются повторно.

## Апелляции (incident lifecycle до RESOLVED)

- `GET /me/sessions/{id}/incidents` (`sessions.self`) — после завершения сессии студент
  видит инциденты в статусах CONFIRMED/APPEALED/RESOLVED без AI-метрик и событий.
- `POST /incidents/{id}/appeal {rationale}` (`sessions.self`, владелец сессии,
  инцидент CONFIRMED) → `APPEALED`; проверяющим уходит `incident.appealed`.
- `POST /incidents/{id}/resolve {decision: UPHELD|OVERTURNED, rationale,
  idempotency_key?}` (`appeals.resolve`: EXAM_COMMITTEE, ADMINISTRATOR) → `RESOLVED`;
  решение хранится отдельной записью review и в `appeals.status`, исходные события неизменны
  (подробно — «Прокторинг (F3)»).
- `POST /auth/logout` с заголовком `Authorization` отзывает и access-токен (denylist до
  истечения срока), а не только refresh-семью.

## Фоновый worker (`python -m app.maintenance --loop`)

Идентификаторы выбираются без блокировок, каждая сессия обрабатывается в своей короткой
транзакции (оценивание — в savepoint: сбой автопроверки → `PENDING_MANUAL`, сессия всё равно
закрывается), каждая задача — в своём try. Задачи цикла: `IN_PROGRESS` без heartbeat > 45 с →
`TEMP_OFFLINE` (условный UPDATE, свежий heartbeat не затирается; аудит `session.temp_offline`);
активные сессии с `server_deadline + grace` в прошлом → `COMPLETED` (аудит
`session.auto_submitted` с баллами; `TEMP_OFFLINE` с `offline_action=PAUSE` — только после
`exams.ends_at + extra + grace`); `TEMP_OFFLINE` дольше `offline_terminate_minutes` — только
для политик `offline_action=TERMINATE` → `TERMINATED` (`termination_reason=OFFLINE_POLICY`);
сессии в CREATED…READY после окончания окна экзамена → `TERMINATED` (`WINDOW_CLOSED`, без
оценивания); retention. Legal hold evidence: инцидент CONFIRMED/APPEALED — хранение до решения;
RESOLVED с UPHELD — ещё `retention_days` политики после решения; OVERTURNED/REJECTED — обычный
срок. Снимки личности удерживаются только на время апелляции. Объект удаляется независимо от
статуса строки; зависшие PENDING (evidence > 24 ч, снимки > 1 ч) удаляются. После каждого цикла
(если БД доступна) Unix-время пишется в `WORKER_HEARTBEAT_FILE` (по умолчанию
`/tmp/worker-heartbeat`). Политика (id, версия, профиль риска, правила) фиксируется в
`policy_snapshot` при создании сессии.
- `GET /integrations` не возвращает значения ключей `*secret*`, `*password*`, `*passwd*`,
  `*token*`, `*key*`, `*credential*` из `config` (рекурсивно, включая списки) — они маскируются
  как `"***"`.

## Клиентские модули (`apps/web/src`)

- `api.ts`: `apiFetch: typeof fetch` — добавляет `Authorization`, при 401 один раз
  вызывает refresh и повторяет запрос; без сигнала вызывающего ставит таймаут
  (`DEFAULT_TIMEOUT_MS` = 15 с + время передачи тела при ~64 КБ/с, не более 30 мин; для
  FormData/потоков — 5 мин; ошибка — `ApiError(0, code "TIMEOUT")`); `api<T>(path, init)` —
  JSON-обёртка, `apiWithHeaders<T>` — то же с заголовками ответа (`X-Total-Count`);
  `auth` — `{ login() → {status:"authenticated"|"mfa_required"}, verifyMfa(), changePassword(),
  logout(), restore(), pendingSetup(), getAccessToken(), onChange() }`. `restore()` сначала
  повторяет logout, не дошедший до сервера (флаг `proctoring.pendingLogout` в localStorage),
  без маркера `proctoring_session` refresh не вызывает, на 5xx/429/сеть возвращает `offline`
  (экран повтора, не форма входа). Logout и вход другого пользователя рассылаются вкладкам через
  `BroadcastChannel("proctoring-auth")`; смена `sub` после refresh → перезагрузка страницы;
  403 `PASSWORD_CHANGE_REQUIRED`/`MFA_ENROLLMENT_REQUIRED` вне экранов настройки → перезагрузка
  в сценарий настройки учётной записи.
- `exam/offlineAnswers.ts`: одна запись на `(sessionId, questionId)`;
  `saveAnswerLocally(sessionId, questionId, value, expectedVersion)`,
  `syncPendingAnswers(sessionId, apiBaseUrl, fetcher)` — 409
  `ANSWER_VERSION_CONFLICT` не блокирует очередь: запись помечается `conflict`,
  возвращается в результате `{confirmed, conflicts, rejected, remaining}` (подробности —
  «Сдача экзамена (F2b)»); `clearSessionAnswers(sessionId)` после завершения попытки.
- `proctoring/eventOutbox.ts`: `enqueueEvent(sessionId, event)`,
  `syncEventOutbox(sessionId, apiBaseUrl, fetcher)`, `reconcileAfterReconnect(...)`,
  `fetchSyncState(...)`, `alignSequence(sessionId, lastConfirmed)`; sync защищён от
  параллельного запуска, каждый запрос — с таймаутом. Метки времени ставятся по серверным часам
  (`proctoring/clock.ts`: смещение из `server_time` ответов, `auth.ok`/`ping` WebSocket) и
  фиксируются до отправки (повтор пачки идентичен); 422 `EVENT_TIMESTAMP_OUT_OF_RANGE` →
  перепривязка часов, перештамповка перечисленных событий, повторный отказ — карантин
  (`quarantine`), очередь не блокируется. Каждое событие получает `client_id`; после
  подтверждения хранится «client_id → серверный id» (`confirmedEventIds`), evidence ссылается
  на событие только через него (B8). `clearSessionEvents(sessionId)` — после досылки.
  429 `RATE_LIMITED`: события остаются в очереди, до истечения `Retry-After` (по умолчанию
  10 с, не более 300 с) sync сессии не отправляет запросов (`OutboxRateLimitedError`).
- `proctoring/evidenceUpload.ts`: очередь хранит **шифротекст** и IV, ключ
  (non-extractable `CryptoKey`) — в IndexedDB; расшифровка только в момент upload; один
  `flush` на вкладку (параллельные вызовы ждут общий); при `Retry-After` (429) задание
  откладывается не меньше чем на указанное время, и проход очереди прерывается. `proctoring/evidenceCapture.ts`:
  окно клипа — 10 с до триггера и 7 с после; пока детектор видит тот же эпизод (`onActive`
  детекторов → `extend(eventType, until)`), окно продлевается, перекрывающиеся окна
  объединяются (`mergeEvidenceWindows`), клип не длиннее 55 с (кольцо хранит 60 с); при
  `flush()` перед сдачей клипы сохраняются сразу. Триггеры — `FACE_MISSING`, `MULTIPLE_FACES`,
  `PHONE_DETECTED`, `BOOK_PAPER_DETECTED`, `SCREEN_SHARE_STOP`; их события уходят на сервер
  сразу, остальные — пачками каждые 3 с. После остановки контроллера клипы досылаются
  ещё до 12 минут (`drainEvidence`).
- `proctoring/evidenceBuffer.ts`: init-сегмент WebM хранится отдельно и
  добавляется при `extract`; `mimeType` выбирается через
  `MediaRecorder.isTypeSupported` (H.264 → VP9 → VP8).
- `exam/systemCheck.ts`: экран запрашивается первым (окно выбора требует свежего жеста),
  камера и микрофон — отдельными `getUserMedia`; для экрана требуется
  `displaySurface === "monitor"`; сеть проверяется запросом `GET /api/v1/health`.
- `proctoring/aiRuntime.ts` + `proctoring/ai.worker.ts`: Web Worker (MediaPipe Tasks
  Vision, модели и WASM с нашего origin) с протоколом `{type:"init", backend, objects?}` →
  `{type:"ready", engine, models:{face, objects}, capabilities}` | `{type:"unavailable",
  reason}`; `{type:"frame", bitmap, timestampMs}` → `{type:"observation", faceCount,
  confidence, quality, face: {box, keypoints[6], score} | null, objects:[{label:"phone"|"book",
  confidence}], objectsChecked, timestampMs, models, inferenceMs}` (`face` — самое крупное лицо,
  нормированные координаты, без изображения). События создаются только после временного
  подтверждения (`faceTemporal.ts`, `objectTemporal.ts`, `headPoseTemporal.ts` — HEAD_AWAY:
  калибровка по медиане за первые 10 с; поворот — прокси-рыскание
  `(nose.x − середина глаз)/межзрачковое` > 0,25 дольше 3 с, `payload.direction: left|right`;
  наклон вниз — угол головы Face Landmarker ниже исходного больше чем на 12° дольше 3 с, кроме
  2 с после нажатия клавиши, `payload {duration_ms, pitch_delta, pitch_baseline, direction: down}`)
  и несут `model_version`. Детекторы включаются по блоку
  `proctoring.detectors` сессии; режим MANUAL — без AI.
- `proctoring/audioMonitor.ts`: RMS-энергия микрофона → `VoiceActivityDetector` →
  `VOICE_ACTIVITY` (`model_version: vad-rms-v1`); аудио не записывается.
- `proctoring/voice/`: посторонний голос. Речь (Silero VAD, `voice.worker.ts`) при неподвижных губах
  единственного человека в кадре (`mouthGap` в наблюдении AI-воркера, запрос `lips: true` в `init`) →
  `MULTIPLE_SPEAKERS` (`model_version: silero-vad-v6.3-16k@59892301+lips-v1`, `payload {reason:
  "speech_without_lip_movement", duration_ms, speech_ms, lip_range, lip_samples}`), клип камеры без
  звука. Нужны камера, микрофон и `proctoring.detectors.audio`.

## Фаза B: общие соглашения

### Ошибки
Все новые и изменённые ошибки API: `{"detail": {"code": "UPPER_SNAKE", "message": "english",
...доп. поля}}` через `app.errors.api_error(status, code, message, **extra)`. Фронтенд переводит
`errors.codes.<CODE>` и только при отсутствии перевода показывает `message`. Старые строковые
`detail` постепенно переводятся на коды владельцем модуля.

### Канонические форматы ответов (студент → `value`, автор → `correct_answer`)
| Тип | `value` студента | `correct_answer` (хранение) | Проверка |
|---|---|---|---|
| SINGLE_CHOICE | id варианта (str) | позиция варианта (int, `AnswerOption.position`) | позиция выбранного id == correct |
| MULTIPLE_CHOICE | [id вариантов] | [позиции] | множества позиций равны |
| TRUE_FALSE | bool | bool (вариантов нет) | равенство |
| ORDERING | [id вариантов] в выбранном порядке | [позиции] в правильном порядке | списки позиций равны |
| MATCHING | {id левого варианта: индекс цели (int)} | [индекс цели] по позиции левого варианта; цели — `content.targets: [str]` | все пары верны |
| NUMERIC | number | number; `content.tolerance` | abs(diff) ≤ tolerance |
| FILL_IN_THE_BLANK | str | str или [str] альтернатив; `content.case_sensitive` | совпадение с любой альтернативой после trim |
| SHORT_TEXT, ESSAY | str | — | ручная |
| IMAGE_FILE | {file_id, name, size, type, sha256} (файл загружен заранее) | — | ручная |
Сервер отклоняет `value` неверной формы (422 `ANSWER_INVALID`), в т.ч. id вариантов не этого
вопроса и file_id не этой сессии/вопроса. Варианты перемешивает только сервер (детерминированно
по сессии); ORDERING перемешивается всегда; клиент не сортирует варианты.

### Медиа (same-origin, короткоживущие подписанные ссылки)
- `GET /api/v1/media/{token}` — выдаёт объект из закрытого MinIO через API. Токен: JWT HS256
  (ключ выводится из JWT_SECRET с контекстом `media-token`), поля: object key, media type,
  filename, org, sub (кому выдан), kind (evidence|identity|question|answer), ref, exp, jti.
  Поддерживает `Range: bytes=…` (206, `Accept-Ranges: bytes`), `Content-Type` только из
  белого списка (изображения, video/audio webm/mp4, application/pdf; иначе octet-stream +
  attachment), `Content-Disposition: inline` (`?download=1` → attachment),
  `Cache-Control: private, no-store`. Недействительный токен → 404. Первый доступ по jti
  аудируется (`media.accessed`).
- Все `…/download-url` возвращают `{url: "/api/v1/media/<token>", expires_at}`. MinIO наружу не
  публикуется, `MINIO_PUBLIC_ENDPOINT` больше не нужен.
- `POST /media/presign {kind: EVIDENCE|IDENTITY, id}` → `{url, expires_at}` (ТЗ §18) — та же
  ссылка `/api/v1/media/<token>` по id фрагмента записи или снимка личности: право
  (`proctoring.review` для EVIDENCE, `identity.review` для IDENTITY, иначе 403), область экзамена,
  статус объекта и аудит — как у соответствующего `…/download-url`; чужой или неизвестный id —
  404 `MEDIA_NOT_FOUND`. Presign для загрузки не выдаётся: загрузка идёт только через API
  ([ADR-011](../adr/ADR-011-same-origin-media-delivery.md)).
- Вложения вопросов студенту: в `GET /sessions/{id}` у вопроса `attachments: [{id, filename,
  media_type, url}]`, ссылки действуют до `server_deadline + grace` (не дольше 12 ч).

### Политика прокторинга (`proctoring_policies.settings_json`)
```json
{"disable_ai": false, "detectors": {"face": true, "objects": true, "audio": true, "head_pose": true, "browser": true},
 "require_fullscreen": true, "allow_copy_paste": false,
 "offline_action": "CONTINUE", "offline_terminate_minutes": 15, "retention_days": 30,
 "risk_weights": {}}
```
`disable_ai` (по умолчанию `false`) отключает все AI-детекторы независимо от режима,
сохраняя выбранный режим, контроль браузера и индивидуальные флаги детекторов. Настройка
фиксируется в снимке новой попытки. Стартовая проверка личности и требования к устройствам
настраиваются отдельно. Клиент запускает анализ только после загрузки подтверждённых настроек;
при ошибке загрузки сообщает о недоступности и позволяет повторить загрузку.

`risk_weights` — веса академических сигналов (0–1) для профиля риска `CUSTOM`, например
`{"PHONE_DETECTED": 0.7, "HEAD_AWAY": 0}`: ключи — только сигналы `risk_engine.WEIGHTS`
(неизвестный ключ или значение вне 0–1 → 422 `POLICY_SETTINGS_INVALID`), не указанные сигналы
сохраняют вес по умолчанию (`GET /policies/risk-defaults`). Веса фиксируются в снимке политики
сессии (`policy_snapshot.settings.risk_weights`) и применяются только при `risk_profile=CUSTOM`
(множитель и сглаживание — как у `BALANCED`); для других профилей поле игнорируется.
`offline_action` (ТЗ §23) — поведение при долгом офлайне (`TEMP_OFFLINE`): `CONTINUE` (по
умолчанию; время идёт, дедлайн не меняется), `PAUSE` (время попытки не идёт: при первом запросе
клиента после восстановления связи — heartbeat, autosave, файл ответа, события, submit — сервер
сдвигает `server_deadline` на `now − last_heartbeat_at`, не дальше `exams.ends_at + extra`, аудит
`session.resumed {offline_seconds, deadline_extended_seconds, server_deadline}`; пока попытка офлайн,
прежний дедлайн не отклоняет запись, а worker закрывает её только после окна экзамена + extra),
`TERMINATE` (завершение через `offline_terminate_minutes`, `termination_reason=OFFLINE_POLICY`).
`mode` (ТЗ §5): MANUAL → AI-детекторы (face, objects, audio, head_pose) выключены, browser
остаётся, наблюдает проктор; HYBRID (по умолчанию) и FULL_AI → детекторы как настроено, один и тот
же конвейер (FULL_AI не предполагает живого проктора, решение по инциденту всё равно за человеком);
RECORDED_REVIEW → детекторы как настроено, живого наблюдения нет: пока попытка не COMPLETED/TERMINATED,
сообщения, ручные инциденты, эскалация и завершение — 409 `LIVE_PROCTORING_DISABLED`, review
инцидента — 409 `REVIEW_AFTER_EXAM` (проверка личности доступна). Экзамен может ссылаться на
версию политики (`exams.policy_id`); иначе берётся активная политика организации, иначе значения
по умолчанию выше.

Собственные правила экзамена (`exams.proctoring_json`; поле `proctoring` в `POST/PATCH/GET
/exams`, шаг «Правила прокторинга» мастера): объект со схемой политики без `retention_days` плюс
`mode` и `risk_profile` — `{"mode": "HYBRID", "risk_profile": "BALANCED", "detectors": {…},
"require_fullscreen": true, "allow_copy_paste": false, "offline_action": "CONTINUE",
"offline_terminate_minutes": 15, "risk_weights": {}}`. Сохраняются нормализованными (со всеми
значениями по умолчанию), `risk_weights` — только при `risk_profile=CUSTOM`; ошибки схемы → 422
`EXAM_PROCTORING_INVALID` с `fields`; `null` — экзамен снова следует политике. Если правила заданы,
попытка получает их целиком, а от политики (версии экзамена или активной) — только `retention_days`;
режим MANUAL и приспособления назначения применяются поверх, как раньше. `GET
/policies/effective?exam_id=` по-прежнему описывает политику-основу и дополнительно отдаёт
`exam_rules` (правила экзамена или `null`); `GET /policies/risk-defaults` доступен и с
`exams.manage`.

### Приспособления (accommodations) назначения
`exam_assignments.extra_time_minutes` (0–600) и `accommodations_json`:
`{"disabled_detectors": ["head_pose", …], "note": "…"}`. Дедлайн при старте:
`min(now + duration + extra, ends_at + extra)`.

### Снимок политики сессии и блок `proctoring`
`policy_snapshot` при создании сессии содержит прежние поля + `detectors` (итоговые, с учётом
mode и приспособлений), `require_fullscreen`, `allow_copy_paste`, `retention_days`,
`extra_time_minutes`, `results_visibility`, `policy_id/policy_version`, `rules_source` (`EXAM` —
правила экзамена, `POLICY` — версия политики, `DEFAULT` — политики нет). У попыток, созданных с
23 по 28.12.2026, в снимке остался ключ `score_after_review`: он больше не читается.
`GET /sessions/{id}` отдаёт `proctoring: {mode, detectors, require_fullscreen, allow_copy_paste,
offline_action}`,
`extra_time_minutes`, `exam.allowed_materials`, `exam.results_visibility`.

### Видимость результатов (`exams.results_visibility`)
`HIDDEN` — балл студенту не показывается никогда; `AFTER_GRADING` (по умолчанию) — после
`grading_status = GRADED`; `IMMEDIATE` — сразу после сдачи (предварительный, если есть ручная
проверка). Фильтрация выполняется на сервере во всех ответах для студента
(`score_earned/score_possible = null`).

**Балл и прокторинг** (`score_release.py`). Эпизоды прокторинга балл не задерживают: он
отдаётся студенту по `results_visibility` сразу после сдачи. Если у завершённой попытки есть
нетехнический инцидент в `NEEDS_REVIEW` или `INCONCLUSIVE`, то `SessionResponse`, `last_session` в
`GET /me/assignments` и элементы `GET /me/results` содержат `awaiting_proctor_review: true` —
сведение для студента, что эпизоды проверяет проктор. Признак снимается, когда по каждому такому
инциденту принято решение `CONFIRMED` или `REJECTED`; решение балл не меняет. Технические
инциденты (`CAMERA_LOST`, `NETWORK_LOST` и другие) признак не ставят. С 23 по 28.12.2026 балл
ждал решения проктора; это правило отменено, и ранее задержанные баллы видны.

### WebSocket (дополнения)
Первое сообщение — объект `{"type":"auth","access_token"}`; иное (не объект, бинарный кадр,
неверный JSON) закрывает соединение кодом 4401. `auth.ok {session_id, audience, server_time}`;
`ping {server_time}` после 15 с без сообщений — клиент синхронизирует часы. Студенту сразу после
`auth.ok` и при старте попытки — `exam.time_sync {server_time, server_deadline, status}` (таймер и
часы прокторинга перепривязываются). Все даты — с `Z`.
На процесс API — одна подписка Redis Pub/Sub, сообщения раздаются сокетам локально.
Студенту: `proctor.message {id, body, created_at}`, `session.terminated {reason}`,
`session.status {status, server_deadline}`, `proctor.watching {viewer_id, viewer_name, active}`
(проверяющий открыл или закрыл экран попытки: `POST /sessions/{id}/watch {viewer_id, active}`,
`proctoring.review`, heartbeat каждые 15 с, пока экран открыт; клиент студента убирает
наблюдателя через 45 с без heartbeat), `session.notice {code}` (коды: `TECHNICAL_EVENTS`
{events} — технический сбой, не нарушение; `IDENTITY_RECAPTURE_REQUIRED` — проверяющий
отклонил снимок, нужен новый `PUT …/identity-check`). Проверяющим: `risk.updated {score,
profile, rule_version, factors, technical_events}`, `incident.created|incident.updated
{incident_id, status, severity, primary_event_type, kind}`, `incident.reviewed`,
`incident.escalated {incident_id, to, escalated_at}`, `incident.appealed {incident_id, status,
appeal_id}`, `incident.resolved {incident_id, status, decision}`, `session.status`,
`session.terminated`, `sensor.status {sensors, updated_at}` (при изменении дискретных полей),
`proctor.message {id, created_at, sender_id}`, `proctor.message.acknowledged {id,
acknowledged_at}`, `identity.captured {check_id, recapture}`, `identity.reviewed {check_id,
status}`. Закрытие 4401 со свежим токеном сразу после auth — отказ в доступе: клиент не
обновляет токен (без «шторма» refresh); после `auth.ok` — одно обновление и переподключение.

## Фаза B: эндпоинты по доменам

### Учётные записи и безопасность (F1)
**Вход и MFA (TOTP, RFC 6238: 30 с, 6 цифр, ±1 шаг).**
- `POST /auth/login` → `TokenResponse` или (MFA включена) `{mfa_required: true, mfa_token,
  mfa_expires_at, expires_in: 300}` без токенов и cookie. `POST /auth/mfa/verify {mfa_token, code}`
  → `TokenResponse` + cookie; `code` — 6 цифр TOTP (пробелы допускаются) **или** одноразовый код
  восстановления `xxxx-xxxx-xxxx-xxxx` (регистр и дефисы не важны). Код уже использованного
  30-секундного шага (и более ранних) не принимается — повтор отклоняется и между репликами
  (условная запись зашифрованного состояния, без Redis). 5 неверных кодов сжигают `mfa_token`
  (401 `MFA_TOKEN_INVALID`), плюс `LOGIN_RATE_LIMIT_PER_MINUTE` проверок в минуту на пользователя
  (429). Ошибки: 401 `MFA_TOKEN_INVALID` (истёк/использован → войти заново), 401 `MFA_CODE_INVALID`.
- `GET /auth/me` + `must_change_password`, `mfa_enabled`, `mfa_required`, `face_enrolled`,
  `face_required`, `groups[{id,name}]`, `last_login_at` (обновляется при входе).
- Принудительно (HTTP): при `must_change_password` все эндпоинты кроме `/auth/*` и `/account/*`
  → 403 `PASSWORD_CHANGE_REQUIRED`; роли из `MFA_REQUIRED_ROLES` (по умолчанию ADMINISTRATOR,
  EXAM_COMMITTEE) без MFA → 403 `MFA_ENROLLMENT_REQUIRED`; роли из
  `FACE_ENROLLMENT_REQUIRED_ROLES` (по умолчанию STUDENT) без эталона лица → 403
  `FACE_ENROLLMENT_REQUIRED` (порядок: пароль → MFA → эталон). WebSocket такие учётные записи не
  авторизует (4401). `TokenResponse.setup_required` сообщает то же клиенту сразу при входе/refresh.
  Заблокированный пользователь и отключённая организация — 401 и для access, и для refresh.

**Собственная учётная запись** (`/account/*`, любой вошедший пользователь):
- `POST /account/password {current_password, new_password}` → `TokenResponse` + cookie (новая
  семья); `token_version += 1`, все прочие refresh-семьи отозваны — прочие сеансы завершаются.
  Политика: 6–128 символов, без локальной части e-mail, не частый пароль/последовательность.
  Ошибки: 422 `CURRENT_PASSWORD_INVALID` (не 401: сессия не теряется), 422 `PASSWORD_TOO_WEAK {reasons: [TOO_SHORT|TOO_LONG|
  CONTAINS_EMAIL|TOO_COMMON], min_length}`, 422 `PASSWORD_REUSED`; не более 10 попыток/мин.
- `GET /account/mfa` → `{enabled, enabled_at, required, pending_setup, recovery_codes_remaining}`.
- `POST /account/mfa/setup` → `{secret, otpauth_uri, qr_svg}` (новый секрет, ещё не активен;
  повторный вызов заменяет; 409 `MFA_ALREADY_ENABLED`). `qr_svg` — самостоятельный SVG
  (показывать `<img src="data:image/svg+xml;utf8,…">`).
- `POST /account/mfa/enable {code}` → `{recovery_codes: [10 × "xxxx-xxxx-xxxx-xxxx"]}` —
  показываются один раз, сервер хранит только SHA-256 (422 `MFA_CODE_INVALID`, 409
  `MFA_SETUP_REQUIRED`).
- `POST /account/mfa/recovery-codes {code}` (TOTP) → новый набор кодов, старые недействительны.
- `POST /account/mfa/disable {password, code}` (TOTP или код восстановления) → 204.

**Пользователи** (`/admin/users…`):
- `GET /admin/users?role&q&group_id&status=ACTIVE|DISABLED&limit(≤200)&offset` (`users.read`) →
  `{items, total, limit, offset}`. С `users.manage` — полные `UserResponse` (status, groups,
  mfa_enabled, mfa_required, must_change_password, last_login_at); без него — только активные
  STUDENT/TEACHER/PROCTOR, поля состояния пустые. `q` — подстрока ФИО/e-mail (литерально, `%`/`_`
  экранируются).
- `POST /admin/users {email, full_name, password, role_codes, must_change_password=true,
  group_ids=[]}` (`users.create`) → 201 `UserResponse`; 409 `USER_EXISTS`, 422 `ROLE_UNKNOWN`,
  `GROUP_NOT_FOUND`, `PASSWORD_TOO_WEAK`.
- `PATCH /admin/users/{id} {full_name?, email?, role_codes?}` — ФИО/e-mail: `users.manage`, роли:
  `users.roles.manage`; `PUT /admin/users/{id}/roles {role_codes}` (`users.roles.manage`). Смена
  ролей → `token_version += 1`.
- `POST /admin/users/{id}/disable|enable` (`users.manage`) → `UserResponse`; блокировка
  завершает все сеансы (token_version + отзыв refresh). 409 `CANNOT_DISABLE_SELF`.
- Последний активный ADMINISTRATOR организации не может быть заблокирован или лишён роли: 409
  `LAST_ADMINISTRATOR` (изменения прав сериализуются блокировкой строки организации).
- `POST /admin/users/{id}/password-reset` (`users.manage`) → `{user_id, temporary_password,
  must_change_password: true}` (показать один раз); сеансы пользователя завершаются.
  `POST /admin/users/{id}/mfa-reset` (`users.manage`) → `UserResponse`; сеансы завершаются. Для
  себя оба → 409 `CANNOT_RESET_SELF`.

**Эталон лица** (ТЗ §12):
- `GET /account/face-reference` → `{enrolled, required, enrolled_at, consent_version}`.
- `PUT /account/face-reference` (доступен до завершения настройки), тело — JPEG/PNG ≤
  `IDENTITY_CHECK_MAX_BYTES`, заголовки `Content-Length`, `X-Content-Sha256`, `X-Identity-Details`
  (как у снимка личности), `X-Face-Consent: <consent_version>` → тот же ответ. Ошибки: 403
  `FACE_ENROLLMENT_NOT_ALLOWED` (роль без эталона и без `sessions.self`), 409
  `FACE_ALREADY_ENROLLED` (заменить эталон может только администратор), 422 `FACE_CONSENT_REQUIRED
  {consent_version}`, 422 `FACE_NOT_FOUND` / `FACE_MULTIPLE` / `FACE_TOO_SMALL` /
  `FACE_IMAGE_INVALID {faces}`, 503 `FACE_ENGINE_UNAVAILABLE`, 429 `RATE_LIMITED`
  (`FACE_CAPTURE_RATE_LIMIT_PER_MINUTE`). Аудит `account.face_enrolled`.
- `POST /admin/users/{id}/face-reset` (`users.manage`) → `UserResponse`; эталон REVOKED, фото и
  шаблон удаляются, `face_enrolled=false`. Аудит `user.face_reset`.
- `POST /sessions/{id}/identity-reference/download-url` (`identity.review`) → `{url, expires_at}`
  — эталон студента сессии; 404 `FACE_REFERENCE_NOT_FOUND`. Аудит `identity.reference_url_issued`.

**Группы** (чтение — `users.read`, изменения — `groups.manage` для всех групп или
`groups.manage.own` для групп, созданных пользователем; чужая группа → 403
`GROUP_MANAGE_FORBIDDEN`):
- `GET /admin/groups?q&mine&limit(≤500)&offset` → `{items: GroupResponse[], total, limit, offset}`,
  `GroupResponse {id, name, code, external_id, owner_id, member_count, can_manage, created_at}`;
  `mine=true` — только группы текущего пользователя.
- `POST /admin/groups {name, code?}` → 201 (409 `GROUP_EXISTS`); с `groups.manage.own` без
  `groups.manage` владельцем становится автор (`owner_id`). `PATCH /admin/groups/{id}
  {name?, code?}`, `DELETE /admin/groups/{id}` → 204 (членство удаляется, назначения экзаменов
  по студентам не затрагиваются).
- `GET /admin/groups/{id}/members?q&limit&offset` → `{items: UserResponse[], total, …}`;
  `POST /admin/groups/{id}/members {user_ids ≤ 1000}` → `{group_id, added, already_members,
  member_count}` (идемпотентно; 422 `USER_NOT_FOUND {user_ids}`);
  `DELETE /admin/groups/{id}/members/{user_id}` → 204. С `groups.manage.own` добавляются только
  активные студенты (422 `USER_NOT_STUDENT {user_ids}`).
- `POST /admin/groups/{id}/students {email, full_name, password?}` → 201 `{user_id, email,
  full_name, group_id, temporary_password (null, если пароль задан), must_change_password}`: новая
  учётная запись с ролью STUDENT сразу в группе; 409 `USER_EXISTS {user_id}`, 422
  `PASSWORD_TOO_WEAK`. Аудит `user.created` (`source: group`).
- `POST /admin/groups/{id}/import?dry_run` — импорт студентов в группу, формат и ответ как у
  общего импорта; все строки — студенты (другая роль → строка `ROLE_FORBIDDEN`, существующий
  не-студент → `USER_NOT_STUDENT`), столбец `group` не используется, `groups_created = 0`.
  Аудит `user.created` + `group.students_imported`.
- Для назначения экзамена группам: `app.groups_api.group_member_ids(db, organization_id,
  group_ids)`.

**Импорт CSV** `POST /admin/users/import?dry_run=true|false` (`groups.manage` + `users.create`),
тело `text/csv` (UTF-8, BOM допускается, ≤ 1 МБ, ≤ 2000 строк; разделитель «,» или «;»);
заголовок `email,full_name,role,group,password` (порядок любой, обязательны email и full_name,
роль по умолчанию STUDENT; отсутствующая группа создаётся) →
`{dry_run, created, skipped, groups_created, memberships_added, errors[{line, code, message,
email?, field?}], credentials[{email, full_name, temporary_password}]}`. Коды строк:
`CSV_ENCODING`, `CSV_HEADER_INVALID`, `TOO_MANY_ROWS`, `EMAIL_INVALID`, `DUPLICATE_IN_FILE`,
`FULL_NAME_INVALID`, `GROUP_INVALID`, `PASSWORD_TOO_WEAK`, `ROLE_UNKNOWN`. Существующие
пользователи пропускаются (членство в группе добавляется). Всем созданным —
`must_change_password`; `credentials` — только для сгенерированных паролей и только при
`dry_run=false`. Ошибки запроса: 415 `IMPORT_MEDIA_TYPE`, 413 `IMPORT_TOO_LARGE`, 409
`IMPORT_CONFLICT`. Аудит: `user.created` на каждого + `users.imported`.

**Журнал аудита** `GET /admin/audit-logs?limit(≤200)&offset&action(префикс)&object_type&
object_id&actor_id&actor(подстрока ФИО/e-mail)&created_from&created_to` (`audit.read`) →
`AuditLogResponse[]` (+ `actor_name`, `actor_email`), всего записей — заголовок `X-Total-Count`.

**Политики** `GET/POST /policies`, `GET /policies/{id}`, `POST /policies/{id}/activate`,
`POST /policies/{id}/deactivate` (снять активную версию → новые сессии получают значения по
умолчанию; аудит `policy.deactivated`), `GET /policies/risk-defaults` → `{rule_version, weights}`
(веса сигналов по умолчанию для формы профиля `CUSTOM`) (`policies.manage`): `settings` проверяются схемой `session_rules.PolicySettings` (422
`POLICY_SETTINGS_INVALID {fields: [{field, type, message}]}`) и сохраняются нормализованными (со
всеми значениями по умолчанию). Активация сериализуется блокировкой строки организации (без
дедлоков), в аудите `policy.activated` — предыдущая активная версия.

**Интеграции** `GET/POST /integrations`, `GET /integrations/{id}/sync-jobs?limit` (последние
приёмы данных), `POST /integrations/platonus/sync` — приём (push) сущностей от коннектора
университета, идемпотентно по `idempotency_key` (гонка ключей → тот же job или 409
`SYNC_CONFLICT`). Платформа сама из Platonus не забирает; UI не создаёт сущностей. SSRF при
сохранении: только https (LDAP — ldaps), без учётных данных в URL; всегда запрещены loopback,
link-local, metadata-адреса (169.254.169.254, 100.100.100.200, fd00:ec2::254, …), неканонические
числовые хосты и однословные имена (сервисы платформы); частные сети и внутренние зоны (.local,
.corp, .internal, …) — только при `INTEGRATION_ALLOW_PRIVATE_NETWORKS=true` (по умолчанию, on-prem).
Адаптеры перед соединением обязаны вызвать `ensure_endpoint_allowed_at_connect` (DNS rebinding).

**Rate limit** (middleware, ключ — пользователь из access-токена без обращения к БД, иначе IP;
429 `{detail: {code: "RATE_LIMITED", retry_after}}` + `Retry-After`): загрузки (evidence content,
снимок личности, файлы ответов, вложения и импорт вопросов, импорт CSV) — 60/мин на
пользователя; `POST /sessions/{id}/events` — 240/мин на сессию; `PATCH /sessions/{id}/answers` —
600/мин на сессию; изменения `/admin/*`, `/policies*`, `/integrations*` — 300/мин на
пользователя; `POST /auth/refresh` — 60/мин на IP+cookie. Счётчики — Redis (общие для реплик),
при недоступности Redis — локальные счётчики процесса.

**Denylist токенов при недоступном Redis**: проверка fail-open (авария Redis не останавливает
экзамены), локальный список процесса продолжает работать; если отзыв при logout не записался в
Redis, сервер повышает `token_version` (logout на всех устройствах), чтобы отзыв действовал на всех
репликах.

### Авторинг, проверка, результаты, статистика (F2a)
Модули: `question_api.py` (вопросы; подключает `question_bank_api.py`,
`question_attachments_api.py`, `question_transfer_api.py`), `question_service.py`,
`question_rules.py` (проверка канонических форматов), `exam_api.py` (экзамены, публикация,
архив; подключает `exam_staff_api.py` и `exam_assignments_api.py`), `exam_service.py`,
`exam_assignment_service.py`, `grading.py`, `grading_api.py` (подключает `results_api.py`),
`grading_view.py`, `reports_api.py`, `exam_stats.py`, `authz.py`, `schemas_exams.py`,
`schemas_results.py`. У всех эндпоинтов F2a коды ошибок объявлены в OpenAPI (`responses`,
модель `ApiErrorResponse`).

**Область доступа.** Банк вопросов видят и изменяют его автор и надзорные роли
(`exams.oversee`); остальным — 404 `QUESTION_BANK_NOT_FOUND` / `QUESTION_NOT_FOUND`. Название банка
уникально у одного автора: у разных преподавателей банки могут называться одинаково, поэтому
правильные ответы (`correct_answer_json`) никому другому не отдаются. В экзамен добавляются
только активные вопросы доступных банков (422 `QUESTIONS_UNAVAILABLE`). Управлять экзаменом
(изменять, публиковать, архивировать, назначать, менять сотрудников, оценивать, смотреть
отчёты) может владелец, сотрудник с ролью TEACHER или надзор; сотрудник-PROCTOR видит экзамен
только для наблюдения → 403 `EXAM_MANAGE_FORBIDDEN` (`authorize_exam/authorize_session(…,
manage=True)`). Роли PROCTOR и EXAM_COMMITTEE имеют одинаковые права (`bootstrap.ROLE_PERMISSIONS`:
`exams.oversee`, `proctoring.control`, `appeals.resolve`, `reports.read`, `audit.read`, …), то есть
проктор видит все экзамены организации без записи в `exam_staff`. Недоступные объекты → 404
`EXAM_NOT_FOUND` / `SESSION_NOT_FOUND` / `INCIDENT_NOT_FOUND`.

**Проверка вопроса** (create/update/import/publish) → 422 `QUESTION_INVALID`,
`errors: [{field, code, message, …}]`: `OPTIONS_REQUIRED` (2–100 вариантов у SINGLE/MULTIPLE/
MATCHING/ORDERING), `OPTION_EMPTY`, `OPTION_DUPLICATE`, `OPTIONS_NOT_ALLOWED` (прочие типы),
`CORRECT_REQUIRED`, `CORRECT_TYPE`, `CORRECT_NOT_ALLOWED` (SHORT_TEXT/ESSAY/IMAGE_FILE),
`POSITION_OUT_OF_RANGE`, `POSITION_DUPLICATE`, `ORDER_INCOMPLETE` (ORDERING — перестановка всех
позиций), `TARGETS_REQUIRED` (MATCHING: `content.targets` — 2–100 непустых строк),
`TARGET_DUPLICATE`, `TARGET_OUT_OF_RANGE`, `MATCHING_LENGTH`, `TARGETS_NOT_ALLOWED`,
`TOLERANCE_INVALID` (`content.tolerance` ≥ 0, только NUMERIC), `CASE_SENSITIVE_INVALID`,
`TYPE_UNKNOWN`. Прочие ключи `content` сохраняются как есть (например, `unit`, `placeholder`).

**Оценивание** (`grading.values_equal`) — по таблице канонических форматов; значение неверной
формы оценивается как неверное и никогда не вызывает исключения. Пустой ответ (null, пустая
строка, список или объект) — 0 баллов без ручной проверки. Считаются только вопросы попытки
(`selected_question_ids`), балл вопроса — `points_override` или `points`.

- Банки (`questions.manage`; чтение — ещё `exams.manage`): `GET /question-banks` →
  `[{id, name, description, created_at, created_by, question_count}]`; `POST /question-banks
  {name, description?}` → 201 (409 `QUESTION_BANK_EXISTS`); `GET/PATCH /question-banks/{id}
  {name?, description?}`.
- Вопросы: `GET /question-banks/{id}/questions?q&type&tag&include_inactive&limit(≤1000, 200)
  &offset` → `AuthoringQuestion[]` и заголовок `X-Total-Count` (поиск по тексту и тегу без учёта
  регистра). `AuthoringQuestion` = `QuestionResponse` + `{correct_answer_json, is_active,
  created_by, created_at, updated_at, in_use, exam_count, attachments: [{id, filename,
  media_type, size_bytes, sha256, url, expires_at}]}` (`url` — `/api/v1/media/<token>`).
  `GET /questions/{id}`; `POST /questions {bank_id, question_type, prompt, content?,
  correct_answer?, options: [{text}], points, difficulty?, tags}` → 201; `PUT /questions/{id}`
  (те же поля, `bank_id?` — перенос в свой банк; 409 `QUESTION_IN_USE`, если вопрос входит в
  PUBLISHED/ARCHIVED экзамен; 409 `QUESTION_DELETED`); при изменении текстов вариантов они
  пересоздаются (новые id). `DELETE /questions/{id}` → 204 (мягкое: вопрос остаётся в экзаменах
  и отчётах), `POST /questions/{id}/restore`, `POST /questions/{id}/duplicate` → 201 (копия с
  вариантами и вложениями — способ изменить используемый вопрос).
- Вложения: `POST /questions/{id}/attachments` — тело файл; `Content-Type`
  image/png|jpeg|webp|gif; `Content-Length` ≤ `QUESTION_ATTACHMENT_MAX_BYTES` (5 МБ);
  `X-Filename` (URL-encoded); `X-Content-Sha256` (обязателен) → 201 `{id, filename,
  media_type, size_bytes, sha256}`. Ошибки: 411 `ATTACHMENT_LENGTH_REQUIRED`, 413
  `ATTACHMENT_TOO_LARGE`, 415 `ATTACHMENT_TYPE_UNSUPPORTED` / `ATTACHMENT_TYPE_MISMATCH`
  (сигнатура), 422 `ATTACHMENT_EMPTY` / `ATTACHMENT_INTEGRITY`, 409 `ATTACHMENT_LIMIT` (10) /
  `QUESTION_IN_USE` / `QUESTION_DELETED`. Тело читается после закрытия транзакции; объект —
  `tenant/{org}/question/{question_id}/{yyyy}/{mm}/{dd}/{media_id}.{ext}`, строка `media_files`
  (kind QUESTION_ATTACHMENT). `DELETE /questions/{id}/attachments/{attachment_id}` → 204 (status
  DELETED, `deleted_at`, объект удаляется).
- Импорт/экспорт: `GET /question-banks/{id}/export` → `{format: "proctoring-questions/v1",
  exported_at, bank: {name, description}, questions: [{question_type, prompt, content,
  correct_answer, options: [{text}], points, difficulty, tags}]}` (активные вопросы, без
  вложений; `Content-Disposition: attachment`). `POST /question-banks/{id}/import?dry_run=` с тем
  же JSON → `{created, errors: [{index, code: ITEM_INVALID|QUESTION_INVALID, message,
  problems}], dry_run, question_ids}`: корректные вопросы создаются, ошибочные пропускаются;
  422 `IMPORT_FORMAT_UNSUPPORTED`.
- Экзамены (`exams.manage`): `POST /exams` — прежние поля + `allowed_materials?`,
  `results_visibility` (HIDDEN|AFTER_GRADING|IMMEDIATE), `policy_id?` (версия политики своей
  организации, иначе 422 `POLICY_NOT_FOUND`), `proctoring?` (собственные правила прокторинга
  экзамена, см. «Политика прокторинга»; 422 `EXAM_PROCTORING_INVALID`), `questions_per_attempt?`,
  `requires_screen_share?` (без поля или `null` — настройка организации, исходно `true`);
  `question_ids` может
  быть пустым (черновик). Ответ `ExamResponse` + `can_manage`, `question_count`. `can_manage` —
  право `exams.manage` **и** область управления (владелец, TEACHER-сотрудник, надзор): комиссия
  (`exams.oversee` без `exams.manage`) получает `false`, хотя отчёты и чтение назначений ей доступны.
  `GET /exams?exam_status=` → `ExamSummary[]` (+ `allowed_materials, results_visibility,
  policy_id, questions_per_attempt, randomize_questions, randomize_options, updated_at,
  question_count, can_manage`). `GET /exams/{id}`: сотрудникам — `ExamResponse`, студенту —
  `StudentExamResponse` (без автора) с `questions: []`. `PATCH /exams/{id}` — любые поля POST,
  `question_ids` — полный список и порядок; только DRAFT (409 `EXAM_NOT_EDITABLE`); окно
  проверяется (422 `EXAM_INVALID`, `EXAM_WINDOW_INVALID`); аудит old/new. `POST
  /exams/{id}/publish` (повтор для PUBLISHED — 200) → 409 `EXAM_NOT_READY` с `errors`:
  `EXAM_NO_QUESTIONS`, `QUESTIONS_PER_ATTEMPT_TOO_LARGE`, `EXAM_WINDOW_INVALID`,
  `EXAM_DURATION_EXCEEDS_WINDOW` (длительность больше окна), `EXAM_WINDOW_PASSED`,
  `QUESTION_DELETED`, `QUESTION_INVALID` (с `question_id` и вложенными `errors`). `POST
  /exams/{id}/archive` (DRAFT/PUBLISHED → ARCHIVED; 409 `EXAM_HAS_ACTIVE_SESSIONS` с `count`,
  пока есть незавершённые попытки). `GET /exams/{id}/server-time` → `{server_time}` (UTC, `Z`).
- Сотрудники: `GET /exams/{id}/staff` → `[{exam_id, user_id, role, assigned_at, full_name,
  email}]`; `POST /exams/{id}/staff {user_ids, role}` добавляет или меняет роль (TEACHER требует
  у пользователя `exams.manage`/`exams.grade`, PROCTOR — `proctoring.review`, иначе 422
  `STAFF_ROLE_MISMATCH`) → текущий состав; `DELETE /exams/{id}/staff/{user_id}` → 204 (404
  `STAFF_NOT_FOUND`), аудит `exam.staff_removed` со старой ролью.
- Назначения: `GET /exams/{id}/assignments?q&limit(≤2000, 200)&offset` → `{items: [{id,
  exam_id, student_id, student_name, student_email, groups: [{id, name}], attempts_used,
  last_session: {id, attempt_number, status, grading_status, submitted_at}|null,
  extra_time_minutes, accommodations, assigned_at, assigned_by}], total, limit, offset}` (только
  управляющим — содержит приспособления). `POST /exams/{id}/assignments {student_ids?,
  group_ids?, extra_time_minutes? (0–600), accommodations? ({disabled_detectors, note})}` — хотя
  бы один список; группа → её активные участники с ролью STUDENT; DRAFT и PUBLISHED (ARCHIVED →
  409 `EXAM_ARCHIVED`); 422 `UNKNOWN_STUDENTS` / `UNKNOWN_GROUPS` / `ACCOMMODATIONS_INVALID`;
  ответ 201 — созданные `{id, exam_id, student_id, assigned_at, extra_time_minutes,
  accommodations}`, уже назначенные пропускаются (их число — заголовок `X-Skipped-Count`);
  гонка → 409 `ASSIGNMENT_CONFLICT`. `PATCH /exams/{id}/assignments/{assignment_id}
  {extra_time_minutes?, accommodations?}` → строка списка; `DELETE …` → 204; оба — 409
  `ASSIGNMENT_HAS_SESSIONS`, если по назначению уже есть попытки (условия фиксируются в снимке
  политики сессии).
- Проверка (`exams.grade` + управление экзаменом): `GET /grading/queue?exam_id&include_graded
  &limit` → `[{session_id, exam_id, exam_title, student_id, student_name, attempt_number, status,
  submitted_at, grading_status, pending_count, score_earned, score_possible}]` (COMPLETED/
  TERMINATED с PENDING_MANUAL, старые первыми). `GET /sessions/{id}/grading` (409
  `SESSION_NOT_FINISHED`) → `{session: {id, exam_id, exam_title, student_id, student_name,
  student_email, attempt_number, status, started_at, submitted_at, grading_status, score_earned,
  score_possible}, items: [{question_id, number, question_type, prompt, content_json, options,
  correct_answer, max_points, manual, answered, value, version, answered_at, is_correct,
  awarded_points, requires_manual_grading, graded_at, graded_by, grader_comment, overridden,
  file: {id, filename, media_type, size_bytes, sha256, url, expires_at}|null, attachments}]}`.
  `PATCH /sessions/{id}/answers/{question_id}/grade {awarded_points, comment?}` →
  `{session_id, question_id, awarded_points, grading_status, comment, is_correct, score_earned,
  score_possible}`: ручная оценка открытых вопросов и исправление автоматической оценки закрытых
  (аудит `answer.manually_graded` / `answer.grade_overridden`: старый и новый балл, комментарий,
  балл сессии); `comment` не передан — прежний сохраняется, null или "" — удаляется; 404
  `QUESTION_NOT_IN_ATTEMPT` / `ANSWER_NOT_FOUND`, 409 `SESSION_NOT_FINISHED`, 422
  `POINTS_EXCEED_MAX`.
- Результаты студента: `GET /me/results` (`sessions.self`) → `[{session_id, exam_id,
  exam_title, attempt_number, status, started_at, submitted_at, grading_status,
  results_visibility, score_visible, visibility_state: NOT_FINISHED|HIDDEN|AWAITING_GRADING|
  PRELIMINARY|FINAL, score_earned, score_possible, awaiting_proctor_review}]`; баллы — через
  `session_rules.student_scores`. Разбор своей попытки: `GET /me/sessions/{id}/review`
  (`sessions.self`, только своя сессия → иначе 404) → `{result: <элемент /me/results>, items:
  [{question_id, number, question_type, prompt, content_json, options, correct_answer,
  max_points, manual, answered, value, is_correct, awarded_points, requires_manual_grading,
  file, attachments}], answers_visible, answers_visible_after}` — те же данные, что у
  проверяющего (`grading_view.session_grading`), без `grader_comment`/`graded_by`; доступен,
  только когда виден балл (`results_visible_to_student`), иначе 409 `RESULTS_NOT_AVAILABLE
  {visibility_state}`. Правильные ответы открываются, когда экзамен закончился для всех: прошли
  `ends_at` и все `access_until` назначений и ни одна попытка не идёт. До этого `answers_visible:
  false`, `correct_answer`, `is_correct` и `awarded_points` = `null` (отметка «неверно» сама
  раскрывает ответ), варианты ORDERING и MATCHING перемешаны. `answers_visible_after` — самое
  раннее время открытия или `null`, если окно закрылось, но кто-то ещё пишет.
- Отчёты (`reports.read` + управление экзаменом; просмотр аудируется): `GET
  /reports/sessions/{id}` → `SessionReportResponse` (+ `student_name, student_email,
  exam_title, attempt_number, grading_status`; `risk_score: null` — оценки риска нет);
  `GET /reports/exams/{id}/sessions` → `SessionReportResponse[]`; `GET /reports/exams/{id}/stats`
  → `{exam_id, exam_title, generated_at, totals: {assigned, sessions, finished, in_progress,
  graded, pending_manual, average_score_fraction, min_score_fraction, max_score_fraction},
  questions: [{question_id, number, question_type, prompt (≤300), max_points, presented,
  answered, graded, correct, correct_rate, average_points_fraction, pending_manual}]}` (по
  завершённым попыткам; `presented` учитывает случайную выборку); `GET
  /reports/exams/{id}/export.csv` — прежние колонки и в конце `student_name, student_email,
  exam_title, attempt_number, grading_status, submitted_at, identity_status,
  termination_reason` (текст, начинающийся с `= + - @`, экранируется апострофом).
- Журнал преподавателя (`gradebook_api.py`; `reports.read`; просмотр и экспорт аудируются —
  `report.gradebook_viewed` / `report.gradebook_exported`, объект `group`): `GET
  /gradebook/groups` → `{items: [{id, name, code, member_count, exam_count, kind:
  GROUP|UNGROUPED}]}` — группы в
  области пользователя (`authz.accessible_group_filter`: надзору — все группы организации,
  остальным — свои и группы студентов, назначенных на управляемые экзамены; то же правило у
  фильтра групп аналитики). Последний элемент — раздел «Без группы» (`id = "ungrouped"`,
  `kind = "UNGROUPED"`): студенты, назначенные на управляемые PUBLISHED/ARCHIVED экзамены и не
  входящие ни в одну видимую пользователю группу; элемента нет, если таких студентов нет.
  `ungrouped` принимается вместо идентификатора группы в обоих адресах ниже (объект аудита —
  `ungrouped`); `GET /gradebook/groups/{id}` → `{group, generated_at, exams:
  [{id, title, status, starts_at, ends_at, max_attempts, assigned, finished, average_fraction}],
  students: [{id, full_name, email, cells: [{exam_id, state: NOT_ASSIGNED|NOT_STARTED|
  IN_PROGRESS|COMPLETED|TERMINATED, attempts, session_id, attempt_number, score_earned,
  score_possible, fraction, grading_status, submitted_at, risk_score}], finished,
  average_fraction}]}` — столбцы: PUBLISHED/ARCHIVED экзамены, которыми пользователь управляет и
  на которые назначен хотя бы один участник группы; ячейка — лучшая завершённая попытка (доля
  балла, затем время сдачи), иначе идущая; балл не зависит от `results_visibility`; чужая группа
  → 404 `GROUP_NOT_FOUND`. `GET /gradebook/groups/{id}/export.csv` — `student_name,
  student_email`, на экзамен два столбца `«Название (дата начала)»` (балл) и `«… %»`, в конце
  `average_percent` (UTF-8 с BOM, формулы экранируются).
- Фронтенд: страницы `QuestionBanksPage`, `ExamsAdminPage`, `GradingPage`, `GradebookPage`
  (`lib/gradebook.ts` — правила показа ячейки), `MyResultsPage`
  (для завершённых попыток встраивает `<StudentAppeals sessionId>`), `ReportsPage`; компоненты
  `components/authoring/**`, `components/grading/**`, `components/results/**`,
  `components/admin/{UserPicker, AssignStudentsForm, AssignStaffForm, ExamExport,
  SessionReportCard}`; логика — `lib/exams/*` (`questionDraft` — редактор ↔ канонический формат,
  для ORDERING хранимый порядок вариантов перемешивается; `examForm` — `datetime-local` в часовом
  поясе пользователя ↔ UTC; `answerDisplay`; `accommodations`; `http` — таймауты запросов;
  `digest` — SHA-256 без защищённого контекста); типы — `lib/types/exams.ts`; переводы —
  `locales/*/{authoring,grading,results,reports}.json`.

### Сдача экзамена (F2b)
Модули: `session_api.py` (назначения, создание, согласие, проверка системы, старт, получение,
сдача), `session_answers_api.py` (автосохранение, файл ответа), `delivery_view.py` (экзамен
попытки глазами студента), `delivery_values.py` (форма `value`), `session_rules.py`,
`schemas_delivery.py`. Все баллы в ответах студенту — через `session_rules.student_scores`
(`results_visible_to_student`): пока балл скрыт, `score_earned/score_possible = null`.
- `GET /me/assignments` → `[{id, exam: {id, title, description, status, starts_at, ends_at,
  duration_minutes, max_attempts, consent_version, requires_camera, requires_microphone,
  requires_screen_share, requires_identity_check, allowed_materials, results_visibility},
  attempts_used, active_session: {id, status, attempt_number, server_deadline, started_at} | null,
  last_session: {id, attempt_number, status, submitted_at, score_earned, score_possible,
  grading_status} | null, can_start, start_blocked_reason: SESSION_OPEN | NO_ATTEMPTS_LEFT |
  NOT_STARTED | WINDOW_CLOSED | null, extra_time_minutes, server_time}]`. `can_start` учитывает
  `starts_at`/`ends_at`, попытки и открытую попытку; клиент обновляет список в момент `starts_at`
  по серверным часам.
- `POST /sessions {assignment_id}` → 201 `SessionResponse` (баллы по видимости). Выборка
  `exams.questions_per_attempt` вопросов детерминирована по сессии (HMAC-SHA256 с `SHUFFLE_KEY`,
  иначе `JWT_SECRET`) → `exam_sessions.selected_question_ids` (авторский порядок; `NULL` — все
  вопросы). Ошибки: 404 `ASSIGNMENT_NOT_FOUND`; 409 `EXAM_UNAVAILABLE`, `EXAM_NOT_STARTED
  {starts_at, server_time}`, `EXAM_WINDOW_CLOSED`, `SESSION_ALREADY_OPEN {session_id}` (формат
  фазы A, без `message`), `NO_ATTEMPTS_LEFT`, `ATTEMPT_CONFLICT`.
- `POST /sessions/{id}/consent` — 422 `CONSENT_REQUIRED {policy_version}`; `…/system-check` —
  409 `SYSTEM_CHECK_NOT_ALLOWED` | `CONSENT_REQUIRED`.
- `POST /sessions/{id}/start` → `LifecycleResponse`; дедлайн `min(now + duration + extra,
  ends_at + extra)`, `extra` — `extra_time_minutes` из снимка политики; возвращаются значения из
  БД. Повтор для уже идущей попытки → 200 с текущим состоянием. 409 `IDENTITY_CHECK_REQUIRED`,
  `SESSION_NOT_READY`, `EXAM_NOT_STARTED`, `EXAM_WINDOW_CLOSED`, `EXAM_UNAVAILABLE`. Публикует
  `session.status` (IN_PROGRESS) проверяющим.
- `GET /sessions/{id}` → `SessionDetailResponse`: поля `SessionResponse` + `exam {…поля
  назначения…, randomize_questions, randomize_options, question_count, questions}`, `answers`,
  `server_time`, `proctoring {mode, detectors{face, objects, audio, head_pose, browser},
  require_fullscreen, allow_copy_paste}`, `extra_time_minutes`. `questions` — только в
  IN_PROGRESS/TEMP_OFFLINE и только вопросы попытки: `{id, question_type, prompt, content_json,
  points, options: [{id, text, position}], targets: [{index, text}], attachments: [{id, filename,
  media_type, url, expires_at}]}`. Порядок вопросов (`randomize_questions`) и вариантов
  (`randomize_options`; ORDERING и MATCHING — всегда) задаёт сервер; `position` — номер в
  порядке показа (авторская позиция не раскрывается). Цели MATCHING — `targets` в перемешанном
  порядке, `index` — индекс в авторском `content.targets` и значение в ответе. Из `content`
  студенту передаются только `tolerance`, `unit`, `case_sensitive`, `placeholder`. Ссылки вложений
  действуют до `server_deadline + grace` (не дольше 12 ч).
- `PATCH /sessions/{id}/answers` → `AnswerResponse`. Порядок проверок: повтор с тем же
  `idempotency_key` возвращает сохранённый результат (и после дедлайна/сдачи; другой вопрос или
  значение → 409 `IDEMPOTENCY_KEY_REUSED`) → 409 `SESSION_NOT_WRITABLE` / `SESSION_DEADLINE_PASSED`
  → 422 `QUESTION_NOT_IN_SESSION` → 422 `ANSWER_INVALID {reason, question_type}` (форма по
  таблице канонических форматов; `null` — ответ очищен, допустим для всех типов; ORDERING —
  перестановка всех вариантов; IMAGE_FILE — значение ровно из ответа загрузки файла этой
  сессии/вопроса) → 409 `ANSWER_VERSION_CONFLICT {current_version}`. Каждое сохранение обновляет
  `last_heartbeat_at`.
- `PUT /sessions/{id}/answers/{question_id}/file` — тело: файл; `Content-Type`
  image/png|image/jpeg|image/webp|application/pdf (иначе 415 `ANSWER_FILE_TYPE_UNSUPPORTED`),
  `Content-Length` обязателен (411 `ANSWER_FILE_LENGTH_REQUIRED`), ≤ `ANSWER_FILE_MAX_BYTES`
  (10 МБ, 413 `ANSWER_FILE_TOO_LARGE {max_bytes}`), `X-Filename` (URL-encoded, путь и управляющие
  символы отбрасываются), `X-Content-Sha256` (необязателен; при расхождении 422
  `ANSWER_FILE_INTEGRITY`), сигнатура содержимого (422 `ANSWER_FILE_SIGNATURE_MISMATCH`), не
  более 10 файлов на вопрос (409 `ANSWER_FILE_LIMIT`). Только вопрос IMAGE_FILE этой попытки
  (422 `ANSWER_INVALID reason=not_a_file_question` / `QUESTION_NOT_IN_SESSION`). Тело читается до
  блокировки сессии. → 201 `{file_id, name, size, type, sha256}` (повтор той же загрузки → 200 с
  тем же файлом). Объект: `tenant/{org}/exam/{exam}/session/{session}/{yyyy}/{mm}/{dd}/answers/
  {question_id}/{file_id}.{ext}`, запись `media_files` (ANSWER_FILE, session_id, question_id),
  аудит `session.answer_file_uploaded`.
- `POST /sessions/{id}/submit` → `SessionResponse` (баллы по видимости). Идемпотентно: для уже
  завершённой собственной попытки (COMPLETED/TERMINATED, в т.ч. worker'ом) → 200 с сохранённым
  результатом. 409 `SESSION_NOT_SUBMITTABLE` до старта. Аудит `session.submitted` содержит
  `score_earned`, `score_possible`, `grading_status`, `late_by_seconds`. Публикует
  `session.status` (COMPLETED) студенту и проверяющим.

Клиент (F2b): значения ответов строго по каноническим форматам, варианты не сортируются;
409 `SESSION_ALREADY_OPEN` открывает `detail.session_id`, `EXAM_NOT_STARTED` показывает обратный
отсчёт по серверному времени. Одна попытка — одна вкладка (Web Lock `exam-session-<id>`).
Очередь ответов в IndexedDB (`proctoring-exam` v3: `answers`, `versions`) удаляет запись только
при совпадении `idempotencyKey` подтверждённого запроса, иначе перебазирует правку на
подтверждённую версию; отклонённые (4xx) ответы не переотправляются до изменения значения;
после завершения попытки локальные ответы удаляются. Сдача — после успешного `flush()` ответов и
`proctoring.flush()` либо по явному подтверждению студента; по дедлайну — автоматически с
повтором по событию `online` в пределах grace. Heartbeat: `{sensors}` из `useProctoring()`.

### Прокторинг (F3)
Ошибки — `{"detail": {"code", "message", ...}}`; коды переводятся в `errors.codes.*`
(`locales/*/proctoring.json`).

**Работа сессии.** `POST /sessions/{id}/heartbeat` — тело необязательно: `{sensors?: {camera,
microphone, screen, ai: active|inactive|not_required|starting|unavailable|stopped|disabled,
ai_engine, fps, fullscreen, visible}}` → `LifecycleResponse`; датчики сохраняются в
`exam_sessions.sensor_status_json/sensor_updated_at`, при изменении проверяющим уходит
`sensor.status`; возврат TEMP_OFFLINE → IN_PROGRESS (при PAUSE — с продлением дедлайна, см.
«Политика прокторинга») публикует проверяющим `session.status` (после autosave и пакета событий —
обоим каналам). Неактивная
сессия — 409 `SESSION_NOT_ACTIVE`. `GET /sessions/{id}/sync-state` →
`last_confirmed_event_sequence` считает только клиентские (положительные) номера.

**Выключенные AI-детекторы.** Сервер проверяет тип события по снимку попытки, включая
`MANUAL`, `disable_ai` и индивидуальные отключения. Новое событие выключенного детектора →
422 `EVENT_DETECTOR_DISABLED {sequence_numbers}` без записи событий, риска и инцидентов.
Отказ атомарен; outbox помещает указанные события в карантин и повторяет остальные, сохраняя
нумерацию. Повтор уже принятой пачки остаётся идемпотентным. `source` не позволяет обойти
проверку. Фоновая сверка лица при отключённом анализе → 409 `IDENTITY_PROBE_DISABLED`.

**События.** `POST /sessions/{id}/events`: типы из каталога ТЗ §34 + `HEAD_AWAY` (low);
`PROCTOR_MANUAL` от клиента — 422 `EVENT_TYPE_UNKNOWN`. confidence/quality округляются до 4
знаков. `started_at ∈ [session.started_at − 5 мин, now + 2 мин]` и `ended_at ≤ now + 2 мин`,
иначе 422 `EVENT_TIMESTAMP_OUT_OF_RANGE {server_time, sequence_numbers, earliest_allowed,
latest_allowed}`: клиент перепривязывает часы и перештамповывает только эти события, повторный
отказ — в карантин (очередь не блокируется). Повтор уже принятой пачки — 200 и после
дедлайна/сдачи. Ответ `{accepted, last_confirmed_sequence, event_ids, server_time}`. Технические
события (CAMERA_LOST, MIC_LOST, NETWORK_LOST, IDENTITY_UNAVAILABLE) образуют инциденты `kind=TECHNICAL`
(AUTO_GROUPED, в очередь review не попадают, подтвердить как нарушение нельзя). Заголовок
и `primary_event_type` инцидента — по самому серьёзному событию. Риск: факторы сглаживаются
вместе со score (сумма вкладов = score), чисто технические пачки академический риск не
пересчитывают, `SCREEN_SHARE_STOP`/`SCREEN_TRACK_ENDED` — один сигнал, `COPY_PASTE` при
`allow_copy_paste` не учитывается; снимок риска — не чаще раза в 10 с (или при изменении ≥ 0,05).

**Evidence.** Создание и загрузка разрешены в активной сессии и ещё 10 минут после
`submitted_at` для клипов, начатых до сдачи (иначе 409 `EVIDENCE_NOT_ACCEPTED`). Повтор с тем
же ключом — 200 (новая запись — 201). Неизвестный триггер — 422 `EVIDENCE_TRIGGER_UNKNOWN
{missing}` (клиент повторяет позже). Срок хранения — `retention_days` снимка политики. Ключ
объекта: `tenant/{org}/exam/{exam}/session/{session}/{yyyy}/{mm}/{dd}/{incident|no-incident}/
{id}.{webm|mp4}`. Тело читается без открытой транзакции; сигнатура WebM (EBML)/MP4 (ISO BMFF)
проверяется (415 `EVIDENCE_FORMAT_INVALID`); 503 `STORAGE_UNAVAILABLE`.
`POST …/evidence/{id}/download-url` → `/api/v1/media/<token>` (только AVAILABLE, иначе 404
`EVIDENCE_NOT_AVAILABLE`).

**Мониторинг (`proctoring.review`).** `GET /exams/{id}/sessions?sort=risk|name|status|created
&limit&offset` (также `exams.grade` | `reports.read`) → строки `SessionMonitorRow` + `sensors, sensor_updated_at, identity_status
(NONE|CAPTURED|VERIFIED|REJECTED), technical_incidents, escalated_incidents,
termination_reason` (текст сотрудника или код `OFFLINE_POLICY`|`WINDOW_CLOSED`), `proctoring_mode`
(MANUAL|HYBRID|FULL_AI|RECORDED_REVIEW из снимка политики, по умолчанию HYBRID); `risk_score: null` —
риск не рассчитывался; `X-Total-Count`.
`GET /sessions/{id}/events?after_sequence&limit≤1000&types=A,B` → `[{id, sequence_number,
event_type, source, severity, started_at, ended_at, confidence, quality_score, model_version,
payload, incident_id, created_at}]` (ручные события — отрицательные `sequence_number`).
`GET /incidents?status=A,B&exam_id&session_id&kind=AUTO|MANUAL|TECHNICAL&event_type=A,B
&escalated=true|false&limit≤200&offset` → `IncidentResponse[]` + `X-Total-Count`;
`IncidentResponse` дополнен `primary_event_type, kind, reviewable, created_by, escalated_to,
escalated_at, escalation_note, student_id, student_name, exam_id, exam_title`, события —
`sequence_number, source, payload`. `POST /incidents/{id}/review` (и `PATCH` по тому же адресу —
псевдоним с тем же идемпотентным обработчиком, ТЗ §18) — только `reviewable`
(NEEDS_REVIEW или INCONCLUSIVE, не TECHNICAL), иначе 409 `INCIDENT_NOT_REVIEWABLE`; в сессии
RECORDED_REVIEW, которая ещё не COMPLETED/TERMINATED, — 409 `REVIEW_AFTER_EXAM`.
`GET /proctor/live?limit=1..500` (по умолчанию 50) — сводка «Идут сейчас» по всем доступным
экзаменам: `{server_time, exams: [{exam_id, title, starts_at, ends_at, active_sessions,
offline_sessions, waiting_sessions, open_incidents, escalated_incidents, max_risk}],
sessions: [{session_id, exam_id, exam_title, student_name, status, risk_score, open_incidents,
last_heartbeat_at, server_deadline}], truncated}` (`proctoring.review`, область экзаменов как у
монитора); `sessions` — идущие попытки (IN_PROGRESS, TEMP_OFFLINE) с наибольшим риском, не более
`limit`; `waiting_sessions` — попытки CREATED…READY; `truncated` — выборка ограничена 5000
незавершёнными попытками.

**Управление (`proctoring.control`).** `POST /sessions/{id}/messages {body ≤ 1000}` → 201
`{id, session_id, body, created_at, acknowledged_at, sender_id, sender_name}`;
`GET /sessions/{id}/messages` (`proctoring.review`); студенту `GET /me/sessions/{id}/messages`
→ `[{id, body, created_at, acknowledged_at}]` и `POST /me/sessions/{id}/messages/{mid}/ack`
(идемпотентно). `POST /sessions/{id}/incidents {title, severity: low|medium|high, note}` → 201
`IncidentResponse` (событие PROCTOR_MANUAL, `kind=MANUAL`, NEEDS_REVIEW, `created_by`).
`POST /incidents/{id}/escalate {to: TEACHER|COMMITTEE, note}` → `IncidentResponse` (409
`INCIDENT_NOT_ESCALATABLE` для технических и решённых). `POST /sessions/{id}/terminate {reason
≥ 10}` → `{session_id, status: TERMINATED, submitted_at, terminated_by, termination_reason,
grading_status}`: ответы оцениваются (сбой автопроверки → PENDING_MANUAL), аудит
`session.terminated`, WS `session.terminated` и `session.status` студенту и проверяющим. В сессии
RECORDED_REVIEW, пока она не COMPLETED/TERMINATED, сообщение, ручной инцидент, эскалация и
завершение отклоняются 409 `LIVE_PROCTORING_DISABLED` (`detail.mode`, `detail.status`); после
завершения попытки ручной инцидент и эскалация доступны.

**Проверка личности.** `PUT /sessions/{id}/identity-check` (JPEG/PNG с проверкой сигнатуры,
`X-Content-Sha256`, `X-Identity-Details` = base64url JSON ≤ 2 КБ `{liveness: {challenge, passed,
duration_ms, attempts?, reason?}, quality, faces, confidence, model_version}`, иначе 422
`IDENTITY_DETAILS_INVALID`) — в статусе IDENTITY_CHECK (→ READY) либо в идущей сессии, если
последний снимок REJECTED (пересъёмка, статус не меняется); иначе 409
`IDENTITY_CHECK_NOT_EXPECTED`. `GET /sessions/{id}/identity-checks` (+ `deleted_at, details,
review_rationale`), `POST …/{check_id}/review {decision, rationale}`: только CAPTURED (409
`IDENTITY_ALREADY_REVIEWED`), не по удалённому снимку (409 `IDENTITY_CHECK_DELETED`). REJECTED:
READY → IDENTITY_CHECK; в идущей сессии студенту `session.notice IDENTITY_RECAPTURE_REQUIRED`.
Студенту `GET /me/sessions/{id}/identity-status` → `{status, check_id, recapture_required,
reviewed_at, decision, session_status, confirmation_method}`; `confirmation_method` — `LOCAL_DEVICE`,
`IN_PERSON`, `SERVER_1TO1` или `null`.

Во время экзамена `POST /sessions/{id}/identity-probe` (JPEG, `X-Content-Sha256`) → `{decision:
MATCH|MISMATCH|UNUSABLE|UNAVAILABLE, similarity}`; кадр не сохраняется. Лица сравнивает браузер, а
сервер подтверждает: в начале попытки, при подозрении и раз в 5 минут. Предел —
`IDENTITY_PROBE_RATE_LIMIT_PER_MINUTE` (30 на студента), дальше 429 с `Retry-After`.

**Апелляции.** `GET /me/sessions/{id}/incidents` (после завершения) → `StudentIncidentResponse`
+ `primary_event_type, appeal_id, appeal_status, appeal_rationale, resolution_rationale,
resolved_at`. `POST /incidents/{id}/appeal {rationale}` создаёт запись `appeals` (одна на
инцидент, 409 `APPEAL_EXISTS`; только после экзамена и для CONFIRMED). `GET /me/appeals`.
`GET /appeals?status=OPEN,UPHELD,OVERTURNED&exam_id&limit&offset` (`appeals.resolve`,
`X-Total-Count`), `GET /appeals/{id}` → сводка + `incident` (с событиями), `reviews`
(история решений), `evidence` (ссылки `/api/v1/media/…`, выдача аудируется), `session`.
`POST /appeals/{id}/resolve {decision: UPHELD|OVERTURNED, rationale, idempotency_key?}` (и
прежний `POST /incidents/{id}/resolve`): решает не тот, кто подтвердил инцидент (409
`SEPARATION_OF_DUTIES`); `appeal.status` = решение, инцидент → RESOLVED.

### Эксплуатация (F4)
- `GET /api/v1/ready` → `{status: ready|not_ready, dependencies: {mysql, redis, minio}, timestamp}`;
  503, если хотя бы одна зависимость не отвечает (таймаут пробы 2 с, одна проба MinIO
  одновременно). `GET /api/v1/health` — живость процесса без зависимостей.
- `X-Correlation-Id`: шлюз передаёт корректный клиентский (`[A-Za-z0-9._-]{1,64}`) или свой
  `$request_id`; API возвращает его в каждом ответе (в т.ч. 429/500 и WebSocket-логах), пишет в
  `audit_logs.correlation_id` и во все строки JSON-логов (`correlation_id`).
- Необработанная ошибка → `500 {"detail": {"code": "INTERNAL_ERROR", "message": "Internal
  server error", "correlation_id": "…"}}` (`errors.codes.INTERNAL_ERROR` во фронтенде; детали — только
  в логе).
- `request.client.host` — адрес клиента: `X-Forwarded-For` принимается только от фиксированного
  адреса шлюза, шлюз его перезаписывает.
- Метрики Prometheus — внутренний порт 9100 (`METRICS_PORT`), через шлюз недоступны. Точки
  интеграции других доменов (`app/metrics.py`, вызовы не бросают исключений):
  `record_events_ingested(event_types)` — после фиксации пакета событий (только новые события);
  `record_incident_created(kind)`; `record_evidence_upload(kind)` / `record_evidence_upload_failure(reason)`
  (`evidence|identity|question|answer`; `storage_error|checksum_mismatch|too_large|invalid_media|rejected|other`);
  `record_heartbeat(sensors)` — в `POST /sessions/{id}/heartbeat`; `track_ws_subscription(audience)` —
  контекстный менеджер на время авторизованной WS-подписки (`student|review`; общее число WS-соединений
  считает middleware); `record_worker_cycle(results, duration_seconds, ok)` — после цикла worker'а.
- Worker запускается как `python -m app.observability --service worker app.maintenance --loop
  --interval 60` (JSON-логи, метрики, возраст `WORKER_HEARTBEAT_FILE`); `logging.basicConfig` в
  модуле worker'а после этого ничего не меняет.

## Модули и владельцы (для параллельной разработки)

Бэкенд (`apps/api/app`):
- Учётные записи и безопасность: `auth_api.py`, `account_api.py`, `admin_api.py`,
  `user_admin_api.py`, `groups_api.py`, `user_import_api.py`, `user_import.py`, `accounts.py`,
  `mfa.py`, `password_policy.py`, `policies_api.py`, `integrations_api.py`, `security.py`,
  `dependencies.py`, `rate_limit.py`, `token_denylist.py`, `integration_secrets.py`,
  `bootstrap.py`, `audit.py`, `schemas_accounts.py`.
- Авторинг, проверка, результаты: `question_api.py`, `question_bank_api.py`,
  `question_attachments_api.py`, `question_transfer_api.py`, `question_service.py`,
  `question_rules.py`, `exam_api.py`, `exam_staff_api.py`, `exam_assignments_api.py`,
  `exam_assignment_service.py`, `exam_service.py`, `grading.py`, `grading_api.py`,
  `grading_view.py`, `results_api.py`, `reports_api.py`, `exam_stats.py`, `authz.py`,
  `schemas_exams.py`, `schemas_results.py`.
- Сдача экзамена: `session_api.py` (назначения студента, создание, согласие, проверка системы,
  старт, получение, автосохранение, файлы ответов, сдача), `session_rules.py`.
- Прокторинг: `session_runtime_api.py` (heartbeat, sync-state), `proctoring_api.py`
  (события, риск, evidence, инциденты, review, сообщения, ручные инциденты, завершение),
  `monitoring_api.py`, `identity_api.py`, `appeals_api.py`, `incidents.py`, `risk_engine.py`,
  `realtime.py`, `broker.py`, `maintenance.py`, `evidence_retention.py`.
- Эксплуатация: `api.py` (health/ready), `observability.py`, `middleware.py`, Dockerfile.
- Общие (изменения согласуются): `models.py`, миграции, `main.py`, `schemas.py` (правка
  только своих классов), `media.py`, `media_api.py`, `errors.py`, `config.py`.

Фронтенд (`apps/web/src`): переводы — `locales/<язык>/<раздел>.json` (общие строки в
`common.json`; русский — в основном бандле, kk/en — отдельными чанками, язык переключается
через `changeLanguage` из `i18n.ts`, а не `i18n.changeLanguage`), общие типы — `lib/types.ts`, права — `lib/permissions.ts`, режим экзамена —
`lib/examModeContext.ts` (`useExamModeWhile(active)`), идентификаторы — `lib/uuid.ts`
(`crypto.randomUUID` недоступен вне защищённого контекста).

## Фаза B: точки стыковки фронтенда и эксплуатации

- `useProctoring(sessionId, policy, enabled, armed, settings?)` (домен прокторинга):
  `settings` — блок `proctoring` из `GET /sessions/{id}` (без него контроллер загружает его сам).
  Возвращает `sensors: SensorSnapshot` (camera, microphone, screen, ai, ai_engine, fps,
  fullscreen, visible) — сдача экзамена отправляет его в `POST /sessions/{id}/heartbeat
  {sensors}` — и `flush(): Promise<void>` (клипы последних секунд, очередь событий, загрузка
  клипов; не дольше ~8 с, best effort, не бросает); сдача экзамена вызывает `flush()` перед
  `POST /submit`. Также `acquireScreen`, `reconnectCamera`, `retryDevices`, `requestFullscreen`,
  `settings`, `cameraLost`, `fullscreen`.
- `useExamSession` (домен сдачи) ретранслирует каждое WS-сообщение студента событием окна
  `SESSION_MESSAGE_EVENT = "proctoring:session-message"` с `detail: {sessionId, message}`;
  `components/exam/ProctorMessages.tsx` (прокторинг) подписывается на него и сам догружает
  `GET /me/sessions/{id}/messages` и `GET /me/sessions/{id}/identity-status` (форма повторного
  снимка при `IDENTITY_RECAPTURE_REQUIRED`). `ExamRunner` встраивает `<ProctorMessages sessionId>`.
  `session.terminated` сдача экзамена трактует как статус TERMINATED.
- `components/appeals/StudentAppeals.tsx` (прокторинг, props `{sessionId}`) встраивается в
  «Мои результаты» (авторинг/результаты) для завершённых сессий.
- Режим экзамена: `ExamFlow` вызывает `useExamModeWhile(running)` (`lib/examModeContext.ts`).
- Worker после каждого цикла записывает время в файл `WORKER_HEARTBEAT_FILE` (по умолчанию
  `/tmp/worker-heartbeat`, Unix-время в секундах); healthcheck контейнера проверяет его возраст.

## Интеграция с LMS (MOOC)

Код — `app/lms_service.py` (логика), `app/lms_api.py` (HTTP), `app/lms_models.py` (таблицы `lms_*`, миграция
`20261019_0025`), `app/lms_admin.py` (клиенты), worker-задача `lms_results`, SPA — `src/lib/lmsLaunch.ts`.
LMS отправляет тест, получает одноразовую ссылку запуска для студента, итог попытки приходит ей подписанным POST.

**Клиент.** `python -m app.lms_admin create --organization <slug> --name <имя> --callback-url <URL итогов>
--return-origin <origin LMS>` печатает `client_key` и `secret` (один раз; `rotate-secret`, `update`, `list`).
Служебный пользователь клиента (роль TEACHER, вход невозможен) — автор банков и экзаменов интеграции.
Экзамены без назначенных прокторов видят все прокторы организации (общий пул, `app/authz.py`).

**Подпись (в обе стороны).** Заголовки `X-LMS-Client`, `X-LMS-Timestamp` (Unix, ±300 с), `X-LMS-Nonce`
(8–64 символа, одноразовый), `X-LMS-Signature = hex(HMAC-SHA256(secret, canonical))`,
`canonical = timestamp \n nonce \n METHOD \n path[?query] \n hex(SHA-256(тело))`. Ошибки: 401
`LMS_SIGNATURE_INVALID`, `LMS_TIMESTAMP_INVALID`, `LMS_REQUEST_REPLAYED`.

| Метод и путь | Назначение |
| --- | --- |
| `GET /integrations/lms/ping` | проверка ключа и подписи → `{ok, client, organization}` |
| `PUT /integrations/lms/exams/{external_id}` | тест → опубликованный экзамен; тело `{title, duration_minutes, max_attempts, questions: [{type: SINGLE_CHOICE\|MULTIPLE_CHOICE, prompt, options: [str], correct: [позиции], points}], requires_*, randomize_*, results_visibility, available_until?}` → `{exam_id, external_id, version, changed, question_count}`. Новый состав (хеш содержимого) — новая версия; прежние архивируются без открытых попыток. 422 `LMS_EXAM_INVALID` (`errors[].index`) |
| `POST /integrations/lms/launches` | `{exam_external_id, user: {external_id, email, full_name}, return_url?}` → 201 `{launch_url, expires_at, exam_id, exam_version, assignment_id, user_id, attempts}`. Студент находится по `external_id`, затем по e-mail, иначе создаётся (только STUDENT, без пароля); учётки с другими ролями — 409 `LMS_USER_CONFLICT`. `return_url` — только с origin из `--return-origin` (422 `LMS_RETURN_URL_FORBIDDEN`) |
| `GET /integrations/lms/results?after=<id>&limit=` | события итогов после курсора → `{items: [{id, event_id, payload}], next_after}` |
| `POST /auth/lms/launch` | браузер: `{token}` из `#lms_launch=<токен>` → сессия как после входа + `{assignment_id, return_url}`; токен одноразовый, 5 минут, 30 запросов в минуту с адреса |

**Итог попытки.** Worker сравнивает итог каждой попытки LMS-экзамена (статус, оценка, баллы, завершение проктором)
с последним событием и при изменении пишет событие в outbox `lms_result_events`; доставка в `callback_url` с
повторами (1, 2, 5, 15, 30, 60 мин; после 30 попыток — FAILED, событие остаётся в ленте). Тело:
`{event_id, sequence, type: attempt.finished|attempt.reopened, exam: {external_id, version, exam_id},
user: {external_id, user_id, email}, attempt: {session_id, attempt_number, status, grading_status, started_at,
submitted_at, score_earned, score_possible, percent, terminated_by_proctor, termination_reason},
proctoring: {risk_score, incidents: {статус: n}}}`. `sequence` растёт: LMS отбрасывает событие попытки, если
уже применила более новое. Worker отправляет запросы наружу, поэтому подключён к сети `edge`.

Настройки: `LMS_PUBLIC_BASE_URL` (адрес сайта в ссылке запуска; пусто — адрес запроса API),
`LMS_DELIVERY_TIMEOUT_SECONDS`.

## Исследовательский пилот SQL.JOIN.01 · DEV

Регистрация маршрутов требует одновременно development и STUDIES_ENABLED=true. В базовом Compose переключатель выключен. В DEV он включён в API и worker. Официальный экзамен, сбор доказательств и итоговая оценка остаются самостоятельными. Участие только с синтетическими данными.

- GET /api/v1/studies возвращает server_time, role, protocols, tasks. Сервер отбирает поля по роли. Для активного шага возвращает turn_id, prompt и deadline_at. Студент видит receipts. Эксперт получает случайный код, условие и очищенный текст. Кэширование отключено.
- POST /api/v1/studies/commands принимает JSON с action, target, expected_version и idempotency_key из 8–64 знаков. Для создания target пустой и версия 0. Команда возвращает id, version, state, receipt_id и server_time. При потере ответа повторить исходное тело. Разный запрос с тем же ключом даёт 409 KEY_REUSED. Конфликт версии даёт 409 VERSION_CONFLICT, нужен свежий GET. Не подменять ключ при автоматической повторной отправке.
- POST /api/v1/studies/technical фиксирует техническую причину NO_BUFFER, EMPTY, EXTRACT или QUEUE в аудите для принадлежащей студенту сессии. Поля session_id, event_id, reason, idempotency_key, expected_version=0. POST /api/v1/studies/storage фиксирует сообщение студента по target, expected_version, idempotency_key и reason. Разрешены STORAGE_UNAVAILABLE по умолчанию, CAMERA_DENIED, CAMERA_UNAVAILABLE и VOICE_UNAVAILABLE (устройство не прошло проверку устного ответа; замеры и звук не передаются). Повтор одной причины на одном шаге возвращает прежнюю квитанцию. Ни один вызов не меняет оценку.
- Диалог по графу переходов (организация LOCAL_ONLY или голосовой пилот). На шаге DIALOGUE GET /api/v1/studies дополнительно возвращает graph_version, graph_digest, step (stage E, A или T; kind MAIN или CLARIFICATION), progress (mandatory — выполненные обязательные действия, clarifications — число уточнений по этапам), voice_trial и voice_seconds (5–30). Идентификатор задания, группа и будущие задания не передаются. Открытая часть графа — apps/web/src/studies/dialogueGraph.json, её пишет python -m app.studies.graph; эталонных ответов в ней нет.
- В таком диалоге команда answer обязана содержать branch с полями version, label (MULTIPLICITY_ERROR, MATCHES_ONLY, PARTIAL или UNCERTAIN) и step (CLARIFY или ADVANCE). Без branch — 422 LOCAL_BRANCH_REQUIRED. Другая версия графа — 409 GRAPH_VERSION_MISMATCH, клиенту нужно обновить страницу. Шаг, не разрешённый графом для этой метки, — 409 INVALID_TRANSITION. Протокол с другим утверждённым графом — 409 GRAPH_CHANGED. Сервер повторяет классификацию подтверждённого текста по тем же правилам: при расхождении с меткой браузера и при UNCERTAIN участник идёт по основной ветви (reason_code DISAGREEMENT или DEFAULT). Следующее задание выбирает только сервер.
- Признак ошибки внутри отрицания даёт UNCERTAIN: слова отрицания и границы фраз лежат в поле denials открытой части графа (версия local-dialogue-3). Манифест протокола хранит shadow — теневую модель, версию инструкции и схемы, или null. Задания A07 и A09 с неутверждённой моделью получают FALLBACK с причиной SHADOW_NOT_APPROVED, с заменённой — MODEL_CHANGED; ответ модели не передаётся.
- Поле answer_method: TEXT (по умолчанию), VOICE_CONFIRMED (подтверждённая расшифровка) или TEXT_FALLBACK (текст после отказа голосового ввода). Два последних значения принимаются только на шаге DIALOGUE участника с голосовым пилотом и его согласием voice_consent=true в команде join; иначе 409 VOICE_TRIAL_ONLY. Текстовый ответ в голосовом пилоте сохраняется как отклонение протокола INPUT_FORMAT. Звук сервер не принимает ни в одном из вызовов.
- Настройки голосового пилота задаются в save: voice_trial (только режим PILOT), voice_seconds (5–30, по умолчанию 30) и voice_lines — записи вопросов из манифеста веб-приложения: ключ реплики → file и sha256. Сервер оставляет только записи реплик E, A, T и уточнений этого банка и хранит их в манифесте протокола; звук он не получает. GET /studies возвращает автору и рецензентам voice_lines и voice_missing (например, E01.kk). Пока список не пуст, publish, approve, freeze и open отвечают 409 VOICE_LINES_REQUIRED; замороженный протокол без записей рецензент возвращает автору командой reject.
- Участнику с голосом GET /studies на шаге DIALOGUE возвращает voice_line — утверждённую запись текущего вопроса или null. В answer поле question_voice: RECORDED, DEVICE, NOT_PLAYED или UNAVAILABLE; без голосового пилота и согласия — 409 VOICE_TRIAL_ONLY. DEVICE и UNAVAILABLE сохраняются как отклонение QUESTION_FORMAT.
- Дизайн исследования (HYB-10). В save поле consent_text (version, ru, kk); без него сохраняется черновик из consent_template ответа GET /studies. Только для mode MAIN: baseline (exam_id своей организации и cutoff, 1–100 %) и sample (error_b, effect_pp, alpha, power, dropout), иначе 422 MAIN_ONLY, BASELINE_EXAM_NOT_FOUND или SAMPLE_INVALID. Манифест хранит consent, baseline и sample с complete_per_group, per_group и total. unsettled перечисляет, чего не хватает основной выборке; пока список не пуст, publish, approve, freeze и open отвечают 409 DESIGN_UNSETTLED. Студент до вступления видит consent, level_required и full. При baseline уровень считает сервер по первой попытке экзамена: 409 BASELINE_REQUIRED — не сдан, BASELINE_PENDING — не проверен; поле level не учитывается. 409 SAMPLE_FULL — набор закрыт. Участие хранит consent (version, language, sha256).
- Отказ участника. Строка WITHDRAWN в выгрузке содержит только code, arm, language, level, status, missing=WITHDRAWN и feedback.
- Комплект заданий K. В bank.items коды K01…K99 — задания теста знаний; шаблон (GET /studies, поле template) содержит черновой комплект из десяти закрытых вопросов. У каждого задания банка обязательны version (1–64 знака), languages (["ru", "kk"] — обе языковые версии утверждаются вместе), family, purpose (KNOWLEDGE, DIALOGUE, CLARIFICATION, PRACTICE или FOLLOWUP — по коду задания) и valid. Отозвать (valid=false) можно только задание K; варианты A01/A02, T01/T02 и P01/F01 обязаны быть одного семейства. Нарушения возвращаются в missing_slots, save отвечает 422 BANK_INVALID. Меньше двух пригодных заданий K — 422 KNOWLEDGE_SET_REQUIRED. Манифест протокола хранит knowledge (total, valid, families, difficulty): это число и состав комплекта, которые утверждают два рецензента. Контрольная работа (P01, F01) в материале или упражнениях даёт замечание CONTROL_WORK_REUSED и 409 AGENT_ISSUES при publish.
- Тест знаний. На шаге TEST GET /studies возвращает prompt, choices (варианты закрытого вопроса) и test (position, total). Отозванные задания не выдаются. Ответ вне вариантов — 422 CHOICE_REQUIRED, он не записывается. K = 100 × correct / valid по пригодным заданиям; каждое задание учитывается один раз. При нуле пригодных заданий K пуст, missing = NO_VALID_ITEMS. Незавершённый тест (TIMEOUT_TEST) оставляет K пустым.
- Рекомендация и повторная работа. Банк хранит lecture_version (версия утверждённой лекции, до 64 знаков) и references — раздел и страницу лекции для каждого вида ошибки E, A, T и R (page — число или диапазон, например 12–14). Они входят в source_hash. Назначение GENERAL или TARGET чередуется блоками внутри каждой группы. После release студент получает source, lecture_version, section, lesson и exercises; в TARGET — ещё page, раздел по своей ошибке и example (упражнение по ошибке). due — дата повторной работы (delay_days протокола, 30), window_until — конец окна (window_days, 7). В попытке записываются released (назначение), opened (открытие материала), reminder (день 30), repeat_started (открытие новой работы), время сдачи работы и absence (WINDOW_CLOSED — не открыта, TIMEOUT_REPEAT — открыта и не сдана).
- Распределение. Манифест хранит allocation: группы A, B, C назначаются блоками внутри языка и исходного уровня (strata), уровень сообщает участник по предварительной оценке (level_source = REPORTED_BY_PARTICIPANT), вид рекомендации чередуется внутри группы. Прогноз и ветка диалога зависят только от ответов участника и протокола: данные прокторинга, риск и сессия в этих шагах не читаются.
- Версия настроек. GET /studies возвращает автору и администратору algorithm (сейчас sql-v4). Протокол, сохранённый более ранней версией, не проходит publish, approve, freeze и open (409 RESAVE). Замороженный протокол старой версии рецензент возвращает автору командой reject.
- Закрытый протокол доступен для export только администратору. JSON содержит rows, dictionary, stats, settings, protocol, hash и report_hash. Второй хэш включает отпечаток протокола, строки и показатели. В строке missing относится к прогнозу, practice_missing к практике, followup_missing к повторному заданию. Поля correct и valid — числитель и знаменатель K, session — привязана ли попытка к экзаменационной сессии (идентификатор сессии не выгружается). Поля feedback, used, repeat_opened, repeat_day и repeat описывают рекомендацию: назначенный вид, открыт ли материал, открыта ли повторная работа, на какой день от назначения она сдана и её балл. Список столбцов закрыт (EXPORT_COLUMNS в app/studies/analysis.py): имён, учётных записей, идентификаторов сессий, текстов ответов, отметок времени и медиа в выгрузке нет. Сохранённую выгрузку проверяет python -m app.studies.analysis export.json: код 0 — те же строки дают те же показатели и суммы. Поля clarifications, voice, input_deviations, question_deviations и disagreements описывают ход диалога: число уточнений, включён ли голос, число текстовых ответов в голосовом пилоте, число вопросов без утверждённой записи и число расхождений меток браузера и сервера. CSV формируется из rows. Хэш относится к канонизированным строкам JSON. Анализ в app/studies/analysis.py использует только структурированные поля.

| Роль | Команды |
|---|---|
| Преподаватель | save с bank, minutes, threshold, mode и practice_window_days. Затем publish. Другой автор может выполнить approve или reject. Владелец оценивает score по scores и fragments. correction добавляет поправку, пока практика не начата. |
| Проктор | GET /studies с diagnostics. До 100 событий организации с временем, кодом причины и номером попытки. Команды запрещены. |
| Администратор | approve, reject, freeze после двух рецензий, open, release для завершённой проверки или повторного назначения экспертов, close, export. |
| Студент | join с consent=true, language ru или kk, level L1 или L2. Ссылка session_id допускает только собственный завершённый экзамен; в организации LOCAL_ONLY она обязательна (422 EXAM_SESSION_REQUIRED). Одна сессия подтверждает одну попытку исследования (409 SESSION_LINKED). Повторный join возвращает ту же попытку с той же группой. Пока пилот LOCAL_ONLY приостановлен, join нового участника отвечает 409 PILOT_PAUSED, а протокол в GET /studies помечен paused: true; начатые попытки продолжаются. answer и submit с turn_id и text. start открывает практику при наличии заблокированного прогноза или повторную задачу в своём окне. read и withdraw. |
| Член экзаменационной комиссии | rate по случайному коду, с тремя баллами и пояснением text. У каждого эксперта отдельная версия назначения. При расхождении подписей требуется третий эксперт. |

Протокол, назначения и квитанции хранятся в study_protocols, study_participations и study_commands. В пилоте неизменяемый манифест содержит собственные материалы, рубрику, варианты и хэш. Тексты исследовательских ответов хранятся однократно в отдельной попытке. Сервер сериализует команды пилота внутри организации. Перед масштабированием следует сократить область блокировки. На организацию допускается один открытый набор PILOT либо MAIN. До старта MAIN нужен закрытый пилот. Группа назначается человеку один раз: участник любого прежнего протокола организации не получает предложения нового протокола, PILOT или MAIN. Прямой join для него возвращает 403 PILOT_PARTICIPANT, в том числе после отзыва согласия.

### Набор, просмотр оригиналов и обезличивание

Параметры методики принимаются только при save. Режим mode принимает PILOT и MAIN. practice_window_days от 1 до 30 определяет срок начала практики после фиксации прогноза, по умолчанию 7 дней. Студент видит practice_until. Просроченный старт даёт 409. Worker переводит попытку в MISSING с причиной PRACTICE_NOT_STARTED, прогноз сохраняется. Срок выполнения после старта задаётся отдельно в minutes.

GET /studies возвращает администратору diagnostics и список originals с target, work и revision без текста. Для POST /api/v1/studies/original нужны target, work (0 для практики, 1 для повторной) и reason из VERIFY_REDACTION или APPEAL. Просмотр разрешён только администратору своей организации вне роли автора, студента, проверяющего диалог и эксперта работы. Возвращается text с Cache-Control private, no-store. В журнале study.original хранятся основание и номер работы, текст туда не попадает. Просмотревший исключается из новых назначений экспертов этой попытки.

Эксперт получает notifications.pending и свои tasks из id, state, version, prompt, solution. Браузер формирует solution.txt из очищенного поля solution. Входящие вложения запрещены. Внешние рассылки отсутствуют.

## Три дополнительных вопроса после экзамена

В PROD задайте `POST_TEST_ENABLED=true`, `API_BUILD_TARGET=voice`, профиль `ai` и `LOCAL_LLM_ALIAS=qwen2.5:3b`. Пересоберите web и api. Внутренняя модель доступна worker по адресу `http://llm:8080/v1`. Быстрый вход и исследовательские маршруты остаются отключёнными. Веб-сборка показывает этот раздел на странице завершённого экзамена и в «Моих результатах». Этап добровольный. Для устного ответа на DEV студент разрешает доступ к микрофону. После озвучки можно включать запись автоматически. При закрытии блока или уходе со вкладки текущая запись отменяется. В исследовании SQL.JOIN.01 сохраняются свои маршруты A/B/C.

Пока идёт экзамен, worker заранее готовит вопросы по выданному варианту. Черновик хранится в Redis до пяти минут после дедлайна и доступен только серверу. После фиксации COMPLETED отдельная фоновая задача ищет сдачи без вопросов. Она работает и после ухода студента со страницы. На каждую пару session_id и submitted_at создаётся одна запись post_test_rounds. Генерация идёт вне транзакции БД. При возобновлении попытки прежний диалог недоступен. У новой сдачи будет свой диалог. TERMINATED и незавершённые сессии исключены. Основной экзамен, банк вопросов, оценки, таймер, данные проктора и выгрузка в LMS не изменяются.

Модель Qwen2.5 3B в отдельном контейнере DEV получает до трёх разных формулировок из выданных студенту заданий. Для коротких тестов допустимы несколько вопросов по одной теме. Набор выбирается по идентификатору попытки, независимо от баллов. Ключи, ответы студента, идентификаторы и риски в модель не передаются. Язык определяется по тексту. Модель использует ограниченную грамматику для казахского, коротких числовых примеров и повторных попыток. Проверки количества, совпадений и терминов не гарантируют педагогическую корректность. Генератор работает последовательно, поэтому при массовой сдаче возможна очередь.

Все запросы требуют sessions.self и принадлежности завершённой сессии текущему пользователю в текущей организации. Префикс маршрутов — `/api/v1/sessions/{session_id}/post-test`.

| Метод и путь | Результат |
|---|---|
| POST `/start` | Экран сдачи автоматически открывает текущий вопрос перед баллами. Если модель ещё занята, сервер сразу формирует три вопроса по шаблонам из заданий варианта. Повторный вызов сохраняет вопросы и ответы. |
| GET на префикс | WAITING при подготовке, READY с id, number от 1 до 3, language, question и history. После третьего ответа DONE с history. FAILED сообщает, возможен ли повтор. |
| GET `/{id}/speech/{number}` | WAV с текстом текущего или уже пройденного вопроса. Авторизация проверяется до озвучивания. Браузер даёт возможность повторить воспроизведение и отключить автоматическое чтение. |
| POST `/{id}/transcribe/{number}` | Только текущий вопрос своего раунда. Тело application/octet-stream, PCM 16 кГц, моно, signed 16-bit little-endian, от 0,5 до 30 секунд. До 12 запросов в минуту на пользователя. Локальный Whisper возвращает text для проверки. Запись и черновик не сохраняются в базе. Ошибка 422 означает, что нужно повторить запись. |
| POST `/{id}/answers` | Объект с number и text от 1 до 2500 знаков. Повтор с тем же текстом безопасен. Пропуск шага, другая версия ответа и устаревшая сдача дают 409. |
| POST `/{id}/retry` | Дополнительная попытка после трёх неудачных автоматических запусков. Всего до пяти попыток. |

Для DEV применяется `infra/scripts/dev.sh build` и `infra/scripts/dev.sh up`. Скрипт сверяет SHA-256 модели. В сборке dev-voice русские вопросы озвучивает локальный Piper с голосом ru_RU-dmitri-medium. В Dockerfile закреплены версия модели и обе контрольные суммы. Для английского и казахского сохранён eSpeak NG. Доступ к модели ограничен внутренней сетью. Вне DEV флаг выключен.

Проверки API запускаются командой `pytest -q apps/api/tests/test_post_test.py`. Сквозной сценарий `pytest -q apps/api/tests/browser_post_test.py -s` использует отдельную тестовую БД. Задайте PHD_DIST с абсолютным путём к сборке DEV, PHD_MODULES с путём к node_modules Playwright, PHD_BROWSER с образом Chromium для этой версии Playwright, PHD_LLM с именем контейнера модели DEV и PHD_VOICE с образом API DEV. В Chromium внешняя сеть отключена. В тесте используется синтетический экзамен.

## Помощники SQL.JOIN.01 в DEV

Миграция `20261217_0028` создаёт `agent_runs`. Дополнительный флаг `STUDY_MODEL_ENABLED=true` включает локальный Qwen в API и worker только при `development` и `STUDIES_ENABLED=true`. В базовом Compose он выключен. Действующие экзамены и их ведомости не получают баллы исследования. Обычные три вопроса после сдачи работают отдельно от протокола SQL.

| Действие | Доступ и результат |
|---|---|
| POST /api/v1/studies/agents/source | A01. Автор передаёт target, expected_version, language (ru или kk), topic. Поиск идёт по сохранённому разделу своего DRAFT. Заголовок начинается с #, страницы разделяются переводом страницы. Ответ содержит reference и найденный фрагмент с хэшем, номером страницы, результатом обучения и разделом либо NO_SOURCE. |
| POST /api/v1/studies/agents/draft | A02. Автор передаёт тот же target и expected_version, reference, confirmed=true и slot (K01, E01, A01, A02, T01 или T02). Фрагмент должен содержать LEFT JOIN. Модель выбирает контекст из ограниченного набора, код формирует согласованный двуязычный вариант с ключом. При недоступной модели используется шаблон с указанием fallback. Изменения сохраняются по команде автора. |
| save, publish, approve, freeze | A03 и A04. На save проверяются варианты, ключ, отрицание, числа и токены SQL. choices у заданий K допускает от 2 до 6 строк, ровно одна совпадает с ключом. Проверка содержания ставится в очередь. RESAVE требует сохранения старого черновика, CHECK_PENDING означает ожидание worker, AGENT_ISSUES требует исправлений. Рекомендации модели оценивают два независимых рецензента. При FALLBACK требуется ручная проверка. |
| POST /api/v1/studies/agents/help/{session_id} | A05. Студент до допуска сообщает LOW_LIGHT или CAMERA_UNAVAILABLE для своей попытки. Запрос повторяемый. Список camera_help ограничен правами проктора или администратора на экзамен. Статус допуска не меняется. |
| POST /api/v1/studies/agents/observations/{session_id} | A05, A06, A11. Проктор или администратор с proctoring.review и доступом к экзамену. Необязательный incident_id обязан принадлежать сессии. Возвращаются профиль, источник и время подтверждения личности (identity, identity_at, rechecked_at, continuity_lost_at), события, ссылки по ID доступных доказательств, статусы инцидентов, решения и их расхождения. evidence: AVAILABLE, MISSING или NOT_REQUIRED_BY_POLICY (LOCAL_ONLY и HYBRID_IDENTITY). sequence_gaps — номера событий локального журнала, которых нет на сервере. questions: CHECK_GAPS, CHECK_SEQUENCE, COMPARE_REVIEWS, VERIFY_IDENTITY, RECHECK_DOCUMENT. Медиа, комментарии проверяющих и учебные ответы не передаются. |
| answer, score | A07 и A08. Решение принимает утверждённая таблица переходов. Неизвестная метка ведёт на предусмотренный маршрут, отсутствие допустимого задания даёт NO_APPROVED_ITEM. Локальная модель работает параллельно для сравнения. A09 запускается после первой зафиксированной оценки. Автору доступны shadow, цитата, разница и отказы ABSTAIN. При отзыве участия сравнение исключается. Влияния на прогноз, практическую работу и итоговый балл нет. |
| release, read | A10. После независимой проверки выдаётся утверждённый материал. Общий режим пропускает персональный пример. При замене фиксируется deviation. |
| export | A12. Администратор получает explanation с идентификаторами таблиц, пропусками, разницей в процентных пунктах и интервалом. При недостатке данных возвращается NO_DATA. Не прошедшее сверку пояснение исключается из выгрузки. |

Журнал хранит организацию, исполнителя, ссылку на объект, версии, время, статус, код отказа и структурированный результат. Цитаты восстанавливаются для автора из диапазонов исходных ответов. В журнал не копируются кадры, ответы, подсказки и полные запросы модели. Помощники и три вопроса после экзамена используют один вычислительный слот DEV. Задания A03, A07 и A09 исполняются вне пользовательской транзакции. Через 110 секунд прерванную задачу можно забрать повторно. При падении модели срабатывает резервный сценарий. При остановке worker новые рецензии ожидают его восстановления.

Для проверки запустите `pytest -q apps/api/tests/test_phd.py apps/api/tests/test_study_agents.py`. Отдельный тест `apps/api/tests/browser_phd.py` использует PHD_DIST, PHD_MODULES и PHD_BROWSER из описания браузерных проверок выше. Независимая разметка RU и KK и измерение ошибок биометрии на реальных устройствах требуются до применения в основном исследовании.
