# Матрица соответствия ТЗ

Сопоставление разделов ТЗ с реализацией и проверками. Статусы: ✅ реализовано и покрыто тестами · ⚙️ реализовано (проверка ручная/интеграционная) · 🔜 следующая версия (по ТЗ) · ↔️ сознательное отступление по решению заказчика (AI-логика OpenProctorAI 1:1, [ADR-022](adr/ADR-022-openproctor-ai-logic.md)).

| § ТЗ | Требование | Реализация | Проверка |
|---|---|---|---|
| 1, 38 | AI — объяснимая подсистема, решение принимает человек | review инцидентов только людьми; авто-вердикт OpenProctorAI — рекомендация, «Засчитать/Аннулировать» — только человек с причиной и аудитом; авто-аннулирование отсутствует | `test_verdict.py`, `test_proctoring.py` ✅ ↔️ авто-вердикт |
| 2 | Полный цикл: назначение → system check → идентификация → тест → прокторинг → отчёт → review → апелляция | `app/services/{exams,sessions,identity,events,incidents,reports,appeals}.py`, `apps/web/src/features/*` | `test_exam_core.py`, `test_proctoring.py`, `tests/e2e/specs/exam-flow.spec.ts` ✅ |
| 2, 13 | Локальный анализ видео/аудио в браузере | `packages/client-ai` (face-api.js + COCO-SSD, `openproctor/*`) | vitest пакета ✅, `docs/ai/detectors.md` |
| 2, 16 | Запись только эпизодов вокруг событий | ring buffer: клип на каждое нарушение 15 с до + 5 с после (OpenProctorAI), объединение соседних, `MediaFile.pre_seconds/post_seconds/trigger_at` | `test_proctoring.py::test_events_incidents_risk_flow` ✅, vitest ring buffer ✅ ↔️ 15 с до события вместо 5–10 |
| 4 | Роли, RBAC на backend и frontend, аудит, недоверие к клиентским role/tenant | `app/core/rbac.py`, `app/api/deps.py` (org из БД), `RequirePermission` в web | `test_auth.py`, `test_exam_core.py::test_rbac_negatives`, `test_users.py` ✅ |
| 5 | Режимы Manual/Hybrid/Full AI/Recorded Review, Hybrid по умолчанию | `ProctoringMode`, шаблоны политик, `Exam.proctoring_mode=HYBRID` | `test_policies.py` ✅ |
| 6 | Стек: React/TS, FastAPI, MySQL, Redis, MinIO, Celery, WS, Nginx, Prometheus/Grafana/Loki, Compose/K8s | `apps/`, `infra/docker/compose.yml`, `infra/helm` | `helm lint`, `compose config` ⚙️ |
| 7 | Функции студента (вход/SSO, список, system check, согласие, идентификация, screen share, autosave, восстановление, предупреждения, завершение, результаты, апелляция) | `features/student/*` | e2e `exam-flow.spec.ts`, vitest `answersStore`, `QuestionView` ✅ |
| 8 | Функции преподавателя | `features/teacher/*`, `api/v1/{courses,questions,exams,sessions,reports}.py` | `test_exam_core.py`, `test_reports.py` ✅ |
| 9 | Функции проктора | `features/proctor/*`, `api/v1/proctor.py`, `incidents.py` | `test_proctoring.py`, e2e `proctor.spec.ts`, vitest `IncidentCard` ✅ |
| 10 | Функции администратора | `features/admin/*`, `api/v1/{users,organizations,policies,ai,admin,audit,monitoring,integrations,localization}.py` | `test_users/organizations/policies/ai/admin/audit/monitoring/localization/integrations.py` ✅ |
| 11 | 10 типов вопросов, серверное время, версии ответов, offline sync, запрет после submit, рандомизация, авто/ручное оценивание | `services/{grading,sessions,randomization}.py`, `QuestionView.tsx`, `useAutosave.ts` | `test_grading.py`, `test_exam_core.py` ✅ |
| 12 | Face verification, liveness, настраиваемый порог, retry при низком качестве, результат с model_version/confidence/quality/timestamp | `services/identity.py`, `IdentityCheck`; клиент — порядок OpenProctorAI: blink-liveness → сверка face-api.js (`confidence = 1 − расстояние`, порог 0.4 ⇔ < 0.6) | `test_exam_core.py::test_full_student_flow`, vitest `IdentityStep` ✅ |
| 13 | Детекторы, Worker Pool, WebGPU→WASM, 2–10 FPS, поля события, temporal confirmation, калибровка, деградация не останавливает autosave | `packages/client-ai/src/openproctor/*`: цикл 1 с (предметы 2 с, звук 0.5 с) в основном потоке, WebGL → CPU, мгновенные нарушения с дебаунсом; поля события сохранены; autosave независим от движка | vitest client-ai ✅ ↔️ без worker pool, адаптивного FPS, temporal confirmation и калибровки |
| 14 | События браузера/экрана; SEB в следующей версии | `client-ai/src/browser-guard.ts`, `lockdown_level` | vitest browser guard ✅; SEB 🔜 |
| 15 | Risk Engine: формула, smoothing, профили, объяснение, technical/academic, merge, сочетания, версии правил | `services/openproctor.py` + `services/risk.py`: `max(min(100, n·20), min(100, Σseverity·5))`, technical/academic, объяснение по типам, версия `openproctor-risk-2.0`; merge инцидентов — `packages/risk-engine::group_incidents` | `test_openproctor_risk.py`, `test_proctoring.py` ✅ ↔️ формула OpenProctorAI вместо R(t), профили не применяются |
| 16 | Encrypted ring buffer, pre/post, SHA-256/codec/duration/size, H.264→WebM, presigned/backend upload, retry queue, retention, аудит просмотра | `client-ai/src/evidence/*`, `services/media.py`, `worker/tasks/{media,retention}.py` | `test_proctoring.py::test_retention_and_legal_hold`, evidence-flow ✅ |
| 17 | Сервисы, stateless, `/api/v1`, идемпотентность, UTC | `app/api/v1/*`, `app/core/idempotency.py`, `UTCDateTime` | все тесты ✅ |
| 18 | Минимальные REST endpoints и WS-события | `docs/api/openapi.json` (152 пути), `app/ws/*`, `packages/contracts/ws-events.md` | проверка присутствия §18 путей при экспорте OpenAPI ✅ |
| 19 | Platonus, LTI 1.3, LDAPS, OIDC/SAML, SMTP, SMS через adapter layer | `services/integrations/proctoring_integrations/*`, `api/v1/integrations.py` | `services/integrations/tests`, `test_integrations.py` ✅ |
| 20 | Модель данных, минимальные поля `proctoring_events` | `app/models/*` (43 таблицы), `db/migrations/versions/*initial_schema.py` | `alembic upgrade/downgrade/check` на MySQL 8.4 ✅ |
| 21 | Object key, buckets, SSE, lifecycle, WORM опционально, закрытый MinIO, короткие signed URL | `app/core/storage.py`, `infra/docker/compose.yml` (minio-init), `MediaFile.legal_hold` | `test_proctoring.py` (object key) ✅ |
| 22 | TLS, Argon2id, MFA, refresh rotation, cookies, CSRF/CSP/HSTS, rate limiting, secrets, аудит, раздельные права, privacy by design, on-premise, фиксация версий | `app/core/{security,middleware,ratelimit,audit}.py`, `deps.py::MFA_PROTECTED`, `ExamSession.*_snapshot` | `test_auth.py`, `test_audit.py`, e2e `login.spec.ts` ✅ |
| 23 | IndexedDB, sequence numbers, ack seq, backoff, server deadline, offline policy, потеря сети — не нарушение, heartbeat 5–15 с | `answersStore.ts`, `useAutosave.ts`, `EventSender`, `session_runtime.py` | `test_proctoring.py::test_offline_reconnect_and_deadline`, e2e reconnect ✅ |
| 24 | Профили нагрузки, p95, батчи, WS без сырых данных, k6 500→10k | `infra/helm/values-*.yaml`, `tests/load/k6` | k6 smoke (50 VU, пилотный Compose-стенд, 4 CPU): REST p95 = 45 мс, autosave p95 = 25 мс (SLO ≤ 800), heartbeat p95 = 33 мс, events p95 = 69 мс, ошибок 0 ✅; профили 1k/5k/10k — на стенде Medium/Large ⚙️ |
| 25 | Метрики, дашборды, логи, correlation_id, без PII | `app/core/{metrics,logging,middleware}.py`, `infra/monitoring` | unit (correlation header) ✅, дашборды ⚙️ |
| 26 | Git, CI, CD, immutable images, SBOM, backup/PITR, IaC, rolling | `.github/workflows/*`, `infra/{docker/backup,helm,terraform,ansible}` | CI pipeline ⚙️ |
| 27 | Desktop-профиль, 3 языка, нейтральные формулировки, статусы датчиков, объяснение риска, WCAG, accommodations | `shared/i18n` (ru/kk/en), `MESSAGE_TEMPLATES`, `SensorBar`, `RiskPanel`, `disabled_detectors` | vitest, `test_exam_core.py` (accommodations) ✅ |
| 28 | Availability/RPO/RTO/Browser/i18n/Security/Audit/Privacy | Helm HA-профили, backup/PITR, hash-chain, retention | `docs/operations/*` ⚙️ |
| 29 | Виды тестирования и критерии приёмки | pytest (39), vitest (web 13, risk-engine 66, client-ai), e2e, k6, security | см. столбец «Проверка» |
| 30–31 | План и критерии production | `CHANGELOG.md`, `docs/operations/deployment.md` (чек-лист §31) | — |
| 32 | Комплект поставки | `docs/README.md` | — |
| 33 | Структура репозитория | корень репозитория | — |
| 34 | Каталог событий | `packages/contracts/events.json` | `packages/contracts/test` ✅ |
| 35 | Lifecycle сессии и инцидента | `packages/contracts/states.json`, `app/core/states.py` | `test_proctoring.py` (переходы) ✅ |
| 36 | ADR-001…008 | `docs/adr/` (+ ADR-009…022 допущения и решения) | — |
| 37 | Научные метрики | `services/reporting/proctoring_reporting/metrics.py`, `GET /reports/research/{exam_id}` | `services/reporting/tests` ✅ |

## Критерии приёмки (ТЗ §29)

| Критерий | Где проверяется |
|---|---|
| Полный экзамен без потери ответов | `test_exam_core.py::test_full_student_flow`, e2e `exam-flow.spec.ts` |
| После разрыва сети ответы синхронизируются | `useAutosave` + IndexedDB (vitest `answersStore`), e2e reconnect, `test_offline_reconnect_and_deadline` |
| Tab/fullscreen/screen-share события с правильными timestamps | `events.py` (коррекция сдвига часов), client-ai browser guard тесты |
| Phone event требует temporal confirmation | ↔️ ADR-022: правило телефона OpenProctorAI — score ≥ порога срабатывания или ≥ 2 наблюдения за 6.5 с (`openproctor-rules.test.ts`) |
| Evidence содержит контекст до и после trigger | `MediaFile.pre_seconds/post_seconds`, ring buffer тесты |
| Проктор видит incident, factors, evidence и выполняет review | e2e `proctor.spec.ts`, vitest `IncidentCard` |
| Review фиксируется в audit log | `test_events_incidents_risk_flow` (audit actions `incident.review`) |
| WebGPU unavailable → WASM/CPU fallback | ↔️ ADR-022: TF.js WebGL → CPU (`openproctor/models.ts`), `ai_fallback` в SensorStatus |
| 1 000+ сессий без потери ответов и роста очередей | k6 профили 1k/5k/10k + метрики `celery_queue_depth` (стенд Medium/Large) |
