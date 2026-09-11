# Диаграммы последовательностей

Обозначения: `Web` — SPA студента (`apps/web`), `AI` — клиентские AI-воркеры и локальный Risk Engine, `API` — FastAPI (любая реплика), `WS` — WebSocket hub, `W` — Celery worker, `Proctor` — консоль проктора. Пути REST, отсутствующие в ТЗ §18, помечены модулем роутера (`sessions.py` и т.д.) — точные пути см. `docs/api/openapi.json`.

## 1. Полный цикл экзамена (§2, §7, §35)

```mermaid
sequenceDiagram
    autonumber
    actor T as Преподаватель
    actor S as Студент
    participant Web
    participant AI
    participant API
    participant DB as MySQL
    participant WS
    actor P as Проктор
    actor C as Комиссия

    T->>API: exams.py: создать экзамен, секции, назначить группе (exams:write, exams:assign)
    API->>DB: exams, exam_sections, exam_assignments; audit
    S->>API: POST /auth/login → access (15 мин) + refresh cookie
    S->>API: GET /exams/{id} (правила, окно, режим)
    S->>API: POST /sessions (Idempotency-Key) → CREATED
    API->>DB: exam_sessions(attempt_no, proctoring_mode)
    Note over Web,API: SYSTEM_CHECK: камера, микрофон, браузер, экран, сеть, производительность, backend AI
    Web->>API: sessions.py: результаты system check + consent(notice_version) → SYSTEM_CHECK
    API->>DB: system_check, consent_records, consent_version
    alt require_identity
        Web->>AI: face verification + liveness (challenge)
        AI-->>Web: confidence, quality, model_version
        Web->>API: identity.py: результат проверки → IDENTITY_CHECK / RETRY при low quality
        API->>DB: identity_checks(result, confidence, quality_score, threshold, model_version)
    end
    Web->>API: sessions.py: готовность (screen share, fullscreen) → READY
    Web->>API: sessions.py: старт попытки → IN_PROGRESS
    API->>DB: snapshot: policy/ai_profile/model_versions, question_order (seed=session.id), deadline_at
    API->>WS: session.status {IN_PROGRESS, deadline_at}
    Web->>WS: {"type":"auth","token"} → auth.ok, exam.time_sync
    loop Экзамен
        Web->>API: PATCH /sessions/{id}/answers (autosave, idempotency_key)
        AI->>Web: события детекторов (temporal confirmation)
        Web->>API: POST /sessions/{id}/events (batch, client_event_id, seq)
        Web->>WS: heartbeat каждые 10 с → heartbeat.ack
        API->>WS: risk.updated / incident.created → ws:exam
        WS-->>P: очередь по risk score, карточка студента
        P->>API: proctor.py: сообщение студенту → WS proctor.message
    end
    S->>API: sessions.py: завершить с подтверждением → SUBMITTING
    API->>DB: submit_session: is_final, автогрейдинг закрытых, PENDING_MANUAL для эссе → COMPLETED
    API->>WS: session.status {COMPLETED}
    T->>API: results:grade — ручная оценка открытых вопросов; GET /reports/sessions/{id}
    P->>API: PATCH /incidents/{id}/review (CONFIRMED/REJECTED/INCONCLUSIVE) → audit, WS incident.reviewed
    S->>API: appeals.py: подать апелляцию (appeals:submit, окно appeal_window_hours)
    C->>API: appeals.py: решение (appeals:decide) → incident APPEALED → RESOLVED
    API->>DB: audit hash-chain на каждом шаге
```

## 2. Autosave и offline-синхронизация (§11, §23)

```mermaid
sequenceDiagram
    autonumber
    participant Web
    participant IDB as IndexedDB
    participant API
    participant DB as MySQL
    participant W as Worker (watchdog)
    participant WS

    Web->>IDB: сохранить ответ {question_id, answer, version+1, idempotency_key, client_ts}
    Web->>API: PATCH /sessions/{id}/answers [{question_id, answer, version, idempotency_key, client_timestamp}]
    API->>DB: student_answers.version++, answer_revisions(server_timestamp, source=online)
    API-->>Web: {acked: [...], server_time}
    Web->>IDB: пометить синхронизированным

    Note over Web,API: Потеря сети
    Web->>Web: NETWORK_LOST (technical), таймер продолжает идти по deadline_at
    Web->>IDB: ответы и события копятся (seq растёт), evidence — в retry-очередь
    W->>DB: offline_watchdog (15 с): last_heartbeat_at > 30 с → TEMP_OFFLINE, offline_since
    W->>WS: session.status {TEMP_OFFLINE} → прокторам
    alt offline дольше offline_grace_seconds
        W->>DB: по exam.offline_policy: continue | pause | terminate (terminate_session/submit_session)
    end

    Note over Web,API: Reconnect
    Web->>API: POST /sessions/{id}/heartbeat {seq, last_event_seq, client_time}
    API->>DB: TEMP_OFFLINE → IN_PROGRESS, reconnect_count++, offline_seconds_total
    API-->>Web: heartbeat.ack {acked_event_seq, deadline_at, remaining_seconds, server_time}
    API->>WS: session.status {reason: reconnected}
    Web->>API: PATCH /sessions/{id}/answers (неотправленные ревизии, те же idempotency_key)
    API->>DB: дубликаты по idempotency_key → тот же результат; новые → source=offline_sync
    Web->>API: POST /sessions/{id}/events (события с seq > acked_event_seq)
    API-->>Web: {accepted, duplicates, acked_event_seq, client_offset_ms}
    W->>DB: deadline_watchdog (30 с): now > deadline_at → submit_session(auto=True)
```

Гарантии: сервер — источник времени (`deadline_at`, `server_timestamp`); повтор запроса с тем же ключом не создаёт вторую ревизию (ADR-009); потеря сети — техническое событие, не нарушение (§23).

## 3. Ingestion событий → инцидент → `risk.updated` (§13–§15, §18)

```mermaid
sequenceDiagram
    autonumber
    participant AI as Client AI + Local RE
    participant Web
    participant API
    participant RE as risk_engine (python)
    participant DB as MySQL
    participant Redis
    participant WS
    actor P as Проктор

    AI->>AI: детектор phone: кадры 0.9 conf ≥ 2 с → PHONE_DETECTED (temporal confirmation)
    AI->>Web: ClientProctoringEvent {client_event_id, seq, event_type, detector, model_version, confidence, quality_score, started_at, ended_at}
    AI->>AI: локальный R(t) ≥ evidence_trigger → клип из ring buffer (см. §4 ниже)
    Web->>API: POST /sessions/{id}/events {events[≤500], client_time}
    API->>API: check_rate_limit("events", session), валидация типов по events.json
    API->>DB: INSERT proctoring_events (UNIQUE session_id+client_event_id → duplicates), is_technical по каталогу
    API->>DB: exam_sessions.last_event_seq = max(seq); client_received_offset_ms
    API->>RE: RiskEngine(profile_from_dict(session.ai_profile_snapshot)).group_incidents(events, now)
    RE-->>API: IncidentGroup[] (family, merge gap, severity, escalated, co_occurring_families)
    API->>DB: новые группы → incidents(NEW→AUTO_GROUPED→NEEDS_REVIEW), incident_events; existing → расширить
    API->>RE: evaluate(events, at=now, previous_smoothed=session_risk.score)
    RE-->>API: RiskResult {raw, smoothed, level, academic, technical, contributions, interactions, unconfirmed, evidence_trigger}
    API->>DB: session_risk (score, peak_score, top_factors, profile_version, rule_version), risk_snapshots, exam_sessions.risk_score/level
    API->>Redis: PUBLISH ws:exam:{exam_id} incident.created {incident_id, type, severity, factors, is_technical, evidence_pending}
    API->>Redis: PUBLISH ws:exam:{exam_id} risk.updated {score, level, academic_score, technical_score, top_factors, profile_version, rule_version}
    Redis-->>WS: все реплики → локальные сокеты прокторов
    WS-->>P: очередь пересортирована; incident в панели с объяснением
    API-->>Web: EventBatchResult {accepted, duplicates, rejected, acked_event_seq, incidents_created, risk}
    API->>API: metrics: events_total, incidents_total{severity,category}, incident_rate
```

## 4. Evidence: presign → upload → complete → verify (§16, §21; ADR-017)

```mermaid
sequenceDiagram
    autonumber
    participant Web
    participant IDB as IndexedDB (retry queue)
    participant API
    participant DB as MySQL
    participant MinIO
    participant W as Worker (media)
    participant WS

    Web->>Web: evidence_trigger: клип [trigger−pre, trigger+post] из encrypted ring buffer, SHA-256
    Web->>IDB: enqueue {clip, sha256, meta, attempts=0}
    Web->>API: POST /media/presign {session_id, media_kind, content_type, ext, incident_id?, client_event_ids, started_at, ended_at, trigger_at, pre/post_seconds, sha256, codec, duration_ms, size_bytes}
    API->>API: check_rate_limit("upload"), права владельца сессии
    API->>DB: media_files(PENDING, bucket=evidence, object_key=tenant/{org}/exam/{exam}/session/{sid}/{yyyy}/{mm}/{dd}/{incident|no-incident}/{media_id}.{ext}, retention_until)
    API->>MinIO: generate_presigned_url(put_object, SSE AES256, TTL 900 с)
    API-->>Web: PresignOut {media_id, upload_mode, upload{url, PUT, headers}, stream_upload_path, expires_in}
    alt upload_mode = presigned
        Web->>MinIO: PUT url (Content-Type, x-amz-server-side-encryption) → ETag
    else backend_stream (S3 недоступен клиенту)
        Web->>API: PUT stream_upload_path (тело клипа)
        API->>MinIO: put_object(object_key, SSE)
    end
    Web->>API: POST /media/{id}/complete {sha256, size_bytes, duration_ms, codec, encrypted_client_side, etag, incident_id, client_event_ids}
    API->>MinIO: head_object → size, etag, sse
    API->>DB: status=UPLOADED, uploaded_at; incidents.evidence_expected=false
    API-->>Web: MediaOut
    Web->>IDB: dequeue
    W->>DB: verify_pending_uploads (каждые 60 с): media_files UPLOADED
    W->>MinIO: get_object → SHA-256
    alt hash совпал
        W->>DB: VERIFIED, sha256_verified=true; metrics evidence_uploads_total
    else не совпал / объект отсутствует
        W->>DB: FAILED, upload_attempts++; metrics evidence_upload_failures
        W->>WS: publish_event_sync(incident.created-обновление / статус evidence)
        Web->>Web: retry с exponential backoff (1→2→4…≤60 с) → снова presign
    end
    Note over API,MinIO: Просмотр: GET /media/{id}/download → presign_get TTL 120 с + write_audit(media.download)
```

## 5. Review инцидента (§9, §35; ADR-003)

```mermaid
sequenceDiagram
    autonumber
    actor P as Проктор / Преподаватель
    participant API
    participant DB as MySQL
    participant RE as risk_engine
    participant WS
    actor C as Комиссия

    P->>API: GET /incidents/{id} (IncidentDetail: events, reviews, media, factors)
    P->>API: GET /media/{id}/download?mode=view → presigned GET (audit media.view)
    P->>API: PATCH /incidents/{id}/review {decision: CONFIRMED|REJECTED|INCONCLUSIVE, comment, severity_override}
    API->>API: require(incidents:review); assert_transition("incident", NEEDS_REVIEW, decision)
    API->>DB: incident_reviews(append-only: reviewer, previous_status, new_status, comment, severity_override)
    API->>DB: incidents.status, last_decision, last_reviewed_at, severity (override)
    API->>DB: write_audit(action=incident.review, old_values/new_values, ip, user_agent)
    API->>RE: recompute_session_risk (REJECTED исключаются → excluded_incidents)
    API->>DB: session_risk.confirmed_incidents / rejected_incidents
    API->>WS: incident.reviewed {incident_id, decision, reviewer_id, comment, reviewed_at} → ws:exam; risk.updated
    opt Эскалация
        P->>API: incidents.py: escalate {to: teacher|committee, comment}
        API->>DB: escalated_to/by/at; audit; уведомление (notifications)
    end
    opt Пересмотр решения
        C->>API: PATCH /incidents/{id}/review (incidents:final): CONFIRMED ↔ REJECTED ↔ INCONCLUSIVE
        API->>DB: новая запись incident_reviews; audit
    end
    C->>API: incidents.py: resolve → RESOLVED (terminal)
```

## 6. Апелляция (§4, §7, §35)

```mermaid
sequenceDiagram
    autonumber
    actor S as Студент
    participant API
    participant DB as MySQL
    participant N as Worker (notifications)
    actor C as Комиссия
    participant WS

    S->>API: GET /reports/sessions/{id} (results:read_own, results_visibility)
    S->>API: appeals.py: POST {session_id, incident_id?, reason ≥ 10 симв., attachments[media_id]}
    API->>API: require(appeals:submit); exam.appeals_enabled; now ≤ results_released_at + appeal_window_hours
    API->>DB: appeals(SUBMITTED); incident: CONFIRMED|REJECTED|INCONCLUSIVE → APPEALED; audit appeal.submit
    API->>DB: notifications(internal/email → комиссия, преподаватель)
    N->>N: dispatch_pending (20 с) → SMTP/SMS/internal
    C->>API: appeals.py: список (appeals:read), детали AppealDetail (incident, evidence, student)
    C->>API: appeals.py: {status: UNDER_REVIEW}
    C->>API: appeals.py: {status: ACCEPTED|REJECTED, decision_comment}
    API->>API: require(appeals:decide); assert_transition("appeal", ...)
    API->>DB: appeals.decided_by/decided_at; incident APPEALED → RESOLVED (при ACCEPTED — исключение из риска, пересчёт session_risk)
    API->>DB: audit appeal.decide (old/new)
    API->>WS: incident.reviewed → преподаватель/проктор
    API->>DB: notifications → студент (нейтральный текст, локаль пользователя)
```

## 7. SSO через OIDC (§7, §19, §22; ADR-008, ADR-011)

```mermaid
sequenceDiagram
    autonumber
    actor U as Пользователь
    participant Web
    participant API
    participant IdP as OIDC Provider (вуз)
    participant DB as MySQL

    U->>Web: «Войти через SSO» (организация slug)
    Web->>API: integrations.py / auth.py: начать OIDC (provider=oidc, connection организации)
    API->>DB: integration_connections(provider=oidc).config: issuer, client_id, scopes; secret_ref → client_secret из Vault/env
    API->>API: state + nonce + PKCE code_verifier (в Redis, TTL 5 мин)
    API-->>Web: 302 → IdP /authorize?client_id&redirect_uri&scope=openid profile email&state&nonce&code_challenge
    U->>IdP: аутентификация (пароль вуза, MFA IdP)
    IdP-->>Web: 302 redirect_uri?code&state
    Web->>API: callback {code, state}
    API->>API: проверить state (anti-CSRF)
    API->>IdP: POST /token {code, code_verifier, client_secret}
    IdP-->>API: id_token (JWT), access_token
    API->>API: проверить подпись по JWKS, iss, aud, exp, nonce
    API->>DB: users по (auth_provider=oidc, external_id=sub) в организации; при отсутствии — JIT-создание (email, full_name, student_id из claims), роли по mapping из config
    API->>DB: refresh_tokens(family_id); audit auth.login {provider: oidc}
    API-->>Web: TokenPair (access 15 мин, refresh в теле + HttpOnly cookie)
    Note over API,DB: password_hash = NULL; POST /auth/login для oidc-пользователя → 401 invalid_credentials
    Note over API: admin-роль по SSO всё равно требует TOTP MFA платформы для MFA_PROTECTED операций
```

SAML2 — тот же поток с `AuthnRequest`/`Assertion` (подпись, `NameID` → `external_id`); LDAP — прямой bind по LDAPS в `services/auth.login` через адаптер `ldap` при `auth_provider = ldap`.
