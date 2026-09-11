# Глоссарий

| Термин | Определение | Где в коде / ТЗ |
|---|---|---|
| **Accommodations** | Особые условия для студента: дополнительное время, отключение несовместимых gaze/behavior-правил (§27) | `exam_assignments.accommodations`, `users.accommodations`, `ai_profiles.disabled_signals` |
| **Access token** | Краткоживущий JWT (15 мин) с claims `sub, org, roles, mfa` для REST/WS | `core/security.py`, ADR-011 |
| **ADR** | Architecture Decision Record — запись архитектурного решения | `docs/adr/` |
| **AI-профиль (Risk profile)** | Версионированный набор весов, γ, порогов и окон Risk Engine: Low / Balanced / Strict / Custom (§15) | `profiles.json`, `ai_profiles`, ADR-013 |
| **Апелляция (Appeal)** | Оспаривание студентом инцидента или результата; решает комиссия (§7, §35) | `appeals`, `AppealStatus` |
| **Аудит (Audit log)** | Неизменяемый журнал действий с hash-chain: actor, action, object, old/new, IP/device, timestamp (§22, §28) | `audit_logs`, `core/audit.py`, ADR-010 |
| **Autosave** | Сохранение ответов по мере ввода на сервер и в IndexedDB с версиями и серверным временем (§11) | `student_answers`, `answer_revisions` |
| **Backend (AI)** | Среда исполнения inference в браузере: WebGPU (основной), WASM, CPU (fallback) | `SensorStatus.ai_backend`, ADR-004 |
| **Client AI** | Пакет клиентских детекторов, работающих в Web Workers на устройстве студента | `packages/client-ai`, ADR-001 |
| **Confirmation (temporal confirmation)** | Минимальная длительность события (× `confirmation_multiplier`) и минимальное качество, после которых событие учитывается и может создать инцидент | `profiles.json.signals.*.confirmation_seconds`, ADR-013 |
| **Consent / privacy notice** | Уведомление о политике обработки данных и факт согласия перед экзаменом (§7) | `consent_records`, `docs/security/privacy-notice-template.md` |
| **Contributing signals** | Разложение риска на вклады сигналов `{signal, s, q, w, contribution, event_ids}` для объяснимости (§15, §27) | `RiskExplanation.contributions`, `session_risk.top_factors` |
| **Correlation ID** | Идентификатор запроса, сквозной для логов, аудита и WS-конверта (§25) | `core/middleware.py` |
| **Детектор (Detector)** | Клиентский модуль, порождающий события определённого типа (face_presence, phone_object, browser_guard …) | `events.json.detector`, `docs/ai/detectors.md` |
| **Evidence** | Короткий видео/аудио/экранный клип вокруг события (5–10 с до и после) как материал для human review (§16) | `media_files`, ADR-002, ADR-017 |
| **Evidence trigger** | Порог мгновенного риска, при котором клиент формирует клип | `profiles.json.evidence_trigger` |
| **Event (событие прокторинга)** | Нормализованное наблюдение детектора: тип, время, confidence, quality, severity, source (§13, §34) | `proctoring_events`, `events.json` |
| **Event catalog** | Каталог допустимых типов событий, их family/category/severity/signal | `packages/contracts/events.json` |
| **Family** | Группа связанных типов событий (face, attention, objects, audio, browser_focus, screen, input, device, network, quality, manual); основа объединения в инциденты | `events.json.families` |
| **Full AI** | Режим, где AI формирует отчёт и risk score, а дисциплинарное решение всё равно требует human review (§5) | `ProctoringMode.FULL_AI` |
| **Gateway** | Nginx/Ingress перед API: TLS, маршрутизация, лимиты | `infra/`, ADR-016 |
| **Hash-chain** | Связь записей аудита через `prev_hash`/`entry_hash` (SHA-256), проверяемая `verify_chain` | ADR-010 |
| **Heartbeat** | Периодический сигнал клиента (~10 с) с `seq`/`last_event_seq`; отсутствие > 30 с → TEMP_OFFLINE (§23) | `services/session_runtime.py` |
| **Human-in-the-loop** | Принцип: решение о нарушении принимает человек, AI только обнаруживает и ранжирует (§1, §38) | ADR-003 |
| **Hybrid** | Рекомендуемый режим: AI обнаруживает и ранжирует события, человек подтверждает/отклоняет (§5) | `ProctoringMode.HYBRID` |
| **Идемпотентность** | Повторный запрос с тем же ключом даёт тот же результат без дублирования (§17) | `Idempotency-Key`, `client_event_id`, `idempotency_key`, ADR-009 |
| **Identity check** | Face verification / liveness / периодическая проверка с `model_version, confidence, quality_score, timestamp` (§12) | `identity_checks` |
| **Incident (инцидент)** | Группа близких подтверждённых событий одной family с lifecycle NEW → … → RESOLVED (§15, §35) | `incidents`, `IncidentStatus` |
| **Interaction (γ)** | Усиление риска при одновременном присутствии независимых сигналов (`γᵢⱼ·sᵢ·sⱼ`) | `profiles.json.gammas` |
| **Legal hold** | Юридическое удержание evidence — исключение из retention (Object Lock/WORM, §21) | `media_files.legal_hold` |
| **Liveness** | Проверка «живого» присутствия: passive и/или active challenge (моргнуть, повернуть голову) (§12) | `identity_checks.check_type`, `policy.identity.liveness` |
| **Manual / AI OFF** | Режим наблюдения проктором без AI-детекторов (кроме технических) (§5) | `ProctoringMode.MANUAL` |
| **MFA** | Второй фактор (TOTP) — обязателен для admin/super_admin; без него недоступны `MFA_PROTECTED` права (§22) | `api/deps.py`, ADR-011 |
| **Object key** | Путь объекта в MinIO `tenant/{tenant}/exam/{exam}/session/{session}/{yyyy}/{mm}/{dd}/{incident}/{media_id}.{ext}` (§21) | `core/storage.py::object_key` |
| **Offline policy** | Поведение при длительном offline: continue / pause / terminate (§23) | `exams.offline_policy`, `offline_grace_seconds` |
| **Organization (tenant)** | Организация-арендатор; граница изоляции данных | `organizations`, ADR-018 |
| **Permission** | Атомарное право `domain:action`; роли — наборы permissions (§4) | `core/rbac.py::Perm` |
| **Policy (политика прокторинга)** | Настройки детекторов, порогов, identity, evidence, offline, browser, privacy, inference; глобальные/шаблонные/организационные (§10) | `proctoring_policies`, ADR-014 |
| **Presigned URL** | Подписанный короткоживущий URL S3 для загрузки (900 с) / скачивания (120 с) без прямого доступа к MinIO (§21) | `Storage.presign_put/get` |
| **Proctor console** | Консоль проктора: панель экзаменов, очередь по риску, карточка студента, review (§9) | `proctor.py`, `/ws/proctor` |
| **Quality (q)** | Произведение confidence × quality_score события; низкое качество снижает вклад, а не повышает риск (§15) | ADR-013 |
| **Recorded Review** | Режим без live-проктора: инциденты просматриваются после экзамена (§5) | `ProctoringMode.RECORDED_REVIEW` |
| **Refresh token** | Непрозрачный токен (7 дней) с ротацией и семейством (`family_id`) для обнаружения повторного использования | `refresh_tokens`, ADR-011 |
| **Retention** | Правила автоматического удаления evidence, снимков, экспортов, событий, аудита (§10, §16, §21) | `retention_rules`, worker `apply_retention` |
| **Review** | Решение человека по инциденту: CONFIRMED / REJECTED / INCONCLUSIVE; история append-only (§9) | `incident_reviews` |
| **Ring buffer** | Локальный зашифрованный буфер последних 5–10 с медиа на устройстве для формирования evidence (§16) | ADR-002, ADR-017 |
| **Risk Engine** | Двухуровневая (клиент/сервер) объяснимая модель риска `R(t) = clip(Σ w·s·q + Σ γ·s·s)` с temporal smoothing (§15) | `packages/risk-engine`, ADR-013 |
| **Rule version** | Версия формулы/правил Risk Engine (`rules-1.0.0`); меняется при изменении алгоритма | `profiles.json.rule_version` |
| **Saturation** | Длительность события, при которой сигнал `s` достигает 1 | `profiles.json.signals.*.saturation_seconds` |
| **Sensor status** | Состояние камеры, микрофона, screen share, сети, fullscreen, AI backend/FPS/fallback и качества сцены | `SensorStatus`, `exam_sessions.sensor_status` |
| **Session (экзаменационная сессия)** | Попытка студента с lifecycle CREATED → … → COMPLETED / TERMINATED (§35) | `exam_sessions`, `SessionStatus` |
| **Session risk** | Серверный агрегированный риск сессии (текущий, пиковый, уровень, факторы, версии) | `session_risk`, `risk_snapshots` |
| **Severity** | Тяжесть события/инцидента: low / medium / high; может эскалироваться при сочетании сигналов (§15, §34) | `events.json.severity`, `incidents.severity/base_severity/escalated` |
| **Signal (s)** | Нормализованное значение сигнала 0..1 с учётом длительности (saturation), окна и спада | ADR-013 |
| **Smoothing (EMA)** | Экспоненциальное сглаживание риска `α·raw + (1−α)·prev` (§15 temporal smoothing) | `profiles.json.smoothing_alpha` |
| **Snapshot сессии** | Копии политики, AI-профиля, версий моделей, порядка вопросов, зафиксированные при старте (§22) | `exam_sessions.*_snapshot`, ADR-014 |
| **Super Admin** | Роль только для SaaS: tenants, branding, лимиты (§4) | `RoleCode.SUPER_ADMIN`, ADR-018 |
| **System check** | Предэкзаменационная проверка камеры, микрофона, браузера, экрана, сети, производительности и backend AI (§7) | `exam_sessions.system_check`, `SessionStatus.SYSTEM_CHECK` |
| **Technical event** | Событие категории technical (CAMERA_LOST, MIC_LOST, NETWORK_LOST, SCREEN_TRACK_ENDED, SCENE_QUALITY_LOW) — не нарушение, учитывается в `technical_score` (§15, §23) | `events.json.category` |
| **TEMP_OFFLINE** | Состояние сессии при потере связи; возвращается в IN_PROGRESS по heartbeat (§23, §35) | `SessionStatus.TEMP_OFFLINE` |
| **Top factors** | Топ-5 contributing signals для UI проктора | `session_risk.top_factors`, `risk.updated` |
| **WS envelope** | Конверт сообщения WebSocket `{type, ts, correlation_id, session_id, exam_id, data}` (§18) | `ws/hub.py::envelope` |
