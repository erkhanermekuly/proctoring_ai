# Обзор архитектуры (ТЗ §1–§5, §6, §38)

## Назначение системы (§1, §38)

Веб-платформа для проведения контролируемых дистанционных экзаменов: собственный модуль тестирования, AI-прокторинг в браузере студента, ручное наблюдение проктора, review инцидентов, аналитика и апелляции. Целевые заказчики — университеты, колледжи, учебные центры, корпоративные учебные подразделения; языки интерфейса — русский, казахский, английский.

**Ключевой принцип (§1):** единичный AI-сигнал не является доказанным нарушением. AI обнаруживает события, оценивает их качество и устойчивость во времени, объединяет независимые сигналы в объяснимую риск-оценку, а окончательное решение принимает человек — проктор, преподаватель или экзаменационная комиссия — согласно политике организации (ADR-003).

**Итоговое требование (§38):** AI-прокторинг — объяснимая подсистема управления риском и доказательствами, а не автономный механизм наказания; архитектура поддерживает on-premise/self-hosted, локальный browser-side AI, event-based evidence, human-in-the-loop, интеграцию с инфраструктурой вуза и воспроизводимость AI-решений.

## Цели и границы (§2, §3)

| Цель (§2) | Как реализовано |
|---|---|
| Полный цикл: назначение → system check → идентификация → тест → прокторинг → отчёт → review → апелляция | lifecycle сессии §35 (`states.json`), домены `exams / sessions / identity / proctor / incidents / reports / appeals` |
| Локальный анализ видео/аудио на устройстве студента | ADR-001, `packages/client-ai`, контракт `ClientProctoringEvent` |
| Запись только эпизодов вокруг событий | ADR-002, ADR-017, `media_files`, ring buffer |
| Мультимодальный объяснимый Risk Engine с temporal smoothing и порогами | ADR-013, `packages/risk-engine` (Python + TS), профили Low/Balanced/Strict/Custom |
| Режимы Manual, Hybrid, Full AI, Recorded Review | `ProctoringMode`, шаблоны политик в `bootstrap.ensure_policies` |
| Интеграции Platonus, LMS, LDAP/AD, OIDC/SAML | ADR-008, `services/integrations`, `integration_connections` |
| Масштабирование от пилота до 10 000+ | ADR-006, ADR-012, [scaling.md](scaling.md) |
| On-premise как обязательный вариант | Docker Compose (пилот) / Kubernetes; все данные в инфраструктуре заказчика; ADR-016, ADR-018 |

**Не входит в продукт (§3):** автоматическое аннулирование результата по AI-сигналу; скрытая запись без уведомления (см. `consent_records`, privacy notice); обязательная постоянная передача полного видеопотока; интеграция с государственными биометрическими базами без отдельного контракта.

## Роли (§4)

| Роль | Код (`RoleCode`) | Основные функции | Ключевые permissions |
|---|---|---|---|
| Student | `student` | system check, идентификация, экзамен, результаты, апелляция | `sessions:take`, `results:read_own`, `appeals:submit`, `exams:read` |
| Teacher | `teacher` | банк вопросов, экзамены, назначения, результаты, review | `courses:*`, `questions:*`, `exams:*`, `results:*`, `incidents:review`, `reports:*` |
| Proctor | `proctor` | live-наблюдение, очередь инцидентов, сообщения, review | `proctor:live/message/terminate`, `incidents:review/create_manual/escalate`, `evidence:read` |
| Administrator | `admin` | пользователи, роли, политики, AI-пороги, интеграции, аудит | все, кроме `tenants:manage`, `branding:manage` (MFA обязателен) |
| Exam Committee | `committee` | спорные случаи, итоговые решения, апелляции | `incidents:final`, `appeals:decide`, `evidence:download` |
| Super Admin | `super_admin` | только SaaS: tenants, branding, лимиты | все permissions (ADR-018) |

Требования §4: RBAC применяется на backend (`Depends(require(Perm.X))`) и frontend; каждое действие, влияющее на результат, аудируется (ADR-010); сервер не доверяет роли/tenant/user_id из клиента (`CurrentUser` строится из БД по JWT `sub`). Полная матрица — [../security/rbac-matrix.md](../security/rbac-matrix.md).

## Режимы прокторинга (§5)

| Режим | `ProctoringMode` | Детекторы (шаблон политики) | Live-видео / screen | Решение |
|---|---|---|---|---|
| Manual / AI OFF | `MANUAL` | только `browser_guard`, `sensor_guard`, `scene_quality` | разрешено | проктор |
| Hybrid (по умолчанию) | `HYBRID` | все, кроме `gaze_proxy`, `multiple_speakers` | разрешено | AI ранжирует, человек подтверждает |
| Full AI | `FULL_AI` | все, кроме `gaze_proxy`, `multiple_speakers` | запрещено | AI формирует отчёт и risk score, дисциплинарное решение — human review |
| Recorded Review | `RECORDED_REVIEW` | как Hybrid | запрещено | инциденты просматриваются после экзамена |

Шаблоны создаются `bootstrap.ensure_policies()` (`policy-1.0.0`), Hybrid помечен `is_default`.

## Логическая схема (§6)

```mermaid
flowchart LR
    subgraph Client["Браузер студента (React/TypeScript)"]
        UI[Exam UI\nautosave → IndexedDB]
        MD[MediaDevices / Screen Capture\nVisibility / Fullscreen API]
        AI[Client AI Workers\nMediaPipe · ONNX Runtime Web\nWebGPU → WASM/CPU]
        LRE[Local Risk Engine\n+ encrypted Ring Buffer]
        MD --> AI --> LRE
        UI --> LRE
    end
    Client -- "HTTPS /api/v1 · WSS /api/v1/ws" --> GW[Nginx / API Gateway]
    GW --> API[FastAPI (stateless, N реплик)]
    API --> MySQL[(MySQL 8)]
    API --> Redis[(Redis\npub/sub · rate limit · idempotency · broker)]
    API --> MinIO[(MinIO S3\nevidence · exports · temp · avatars)]
    Client -- "presigned PUT/GET" --> MinIO
    Redis --> Worker[Celery Workers\nmedia · sync · notifications · risk · retention]
    Worker --> MySQL
    Worker --> MinIO
    API -. "/metrics · OTLP · JSON logs" .-> Obs[Prometheus · Grafana · Loki · OpenTelemetry]
    Proctor[Консоль проктора / преподавателя / комиссии] -- "HTTPS · WSS" --> GW
    Ext[Platonus · LMS · LDAP/AD · OIDC/SAML · SMTP · SMS] <-- "adapter layer" --> Worker
    Ext <--> API
```

## Стек (§6.1)

| Слой | Технологии | Где в коде |
|---|---|---|
| Frontend | React 18+, TypeScript, Vite | `apps/web` (workspace), `packages/ui` |
| Browser APIs | MediaDevices, Screen Capture, Visibility, Fullscreen, IndexedDB | `apps/web/src`, `packages/client-ai` |
| Client AI | ONNX Runtime Web, MediaPipe Tasks Vision, WebGPU → WASM/CPU | `packages/client-ai`, реестр `ai_models` |
| Backend | Python 3.12, FastAPI, Pydantic 2, SQLAlchemy 2 async, Alembic | `apps/api`, `db/migrations` |
| Async | Celery 5 + Redis | `apps/worker` |
| Database | MySQL 8.x (SQLite in-memory в unit-тестах) | `app/core/db.py` |
| Object storage | MinIO (S3 API, boto3) | `app/core/storage.py` |
| Realtime | WebSocket (Starlette) + Redis Pub/Sub; WebRTC — только live-просмотр при необходимости | `app/ws/` |
| Proxy | Nginx (пилот) / Ingress | `infra/docker`, `infra/helm` |
| Observability | Prometheus (`prometheus-client`), Grafana, Loki, OpenTelemetry (opt-in) | `app/core/metrics.py`, `otel.py`, `logging.py` |
| Deployment | Docker Compose (пилот), Kubernetes/Helm (production) | `infra/`, `Makefile` |

## Серверные сервисы (§17) → модули кода

| Сервис ТЗ | Ответственность | Роутеры `app/api/v1/` | Сервисы / модели |
|---|---|---|---|
| Auth | JWT/OIDC/SAML, RBAC, MFA | `auth.py` | `services/auth.py`, `core/security.py`, `core/rbac.py`, `api/deps.py` |
| User | пользователи, роли, группы | `users.py`, `organizations.py` | `models/auth.py` |
| Exam | экзамены, assignments, sessions, answers | `courses.py`, `questions.py`, `exams.py`, `sessions.py` | `services/randomization.py`, `models/exam.py` |
| Proctoring | события, heartbeat, sensor status | `sessions.py` (events/heartbeat), `identity.py`, `ws/routes.py` | `services/session_runtime.py` |
| Incident | merge, lifecycle, review | `incidents.py`, `proctor.py` | `models/proctoring.py`, `core/states.py` |
| Risk | session risk и аналитика | `risk.py` | `packages/risk-engine` |
| Media | presigned upload/download, metadata, retention | `media.py` | `core/storage.py` |
| Reporting | отчёты и экспорт | `reports.py` | `services/reporting` |
| Integration | Platonus, LMS, LDAP/AD, SSO | `integrations.py` | `services/integrations` |
| Notification | email/SMS/internal | `notifications.py` | worker `notifications` |
| Worker | background jobs, cleanup, sync, post-processing | — | `apps/worker/worker/tasks/*` |
| Admin | политики, AI, настройки, аудит, локализация, мониторинг | `policies.py`, `ai.py`, `admin.py`, `audit.py`, `localization.py`, `monitoring.py`, `appeals.py` | `models/admin.py` |

Все сервисы stateless, API версионируется префиксом `/api/v1`, критические операции идемпотентны (ADR-009), timestamps — UTC (`core/time.py`).

## Сквозные принципы

- **Backend — граница доверия** (§4): `organization_id`, `user_id`, роли берутся только из `CurrentUser`; см. [backend-conventions.md](backend-conventions.md).
- **Серверное время — источник истины** (§11, §23): `deadline_at`, `server_timestamp` ревизий, `exam.time_sync`.
- **Технические события ≠ нарушение** (§15, §23): `category: technical` в каталоге, отдельный `technical_score`.
- **Privacy by design** (§22): минимизация, purpose limitation, retention, аудит доступа — [data-flow-privacy.md](data-flow-privacy.md).
- **Воспроизводимость** (§22, §37): версии моделей/профилей/политик и snapshot в сессии (ADR-007, ADR-014).

## Карта документации

- Диаграммы C4: [c4-context.md](c4-context.md), [c4-container.md](c4-container.md), [c4-component-api.md](c4-component-api.md).
- Динамика: [sequence-diagrams.md](sequence-diagrams.md), [state-machines.md](state-machines.md).
- Данные: [er-diagram.md](er-diagram.md), [data-dictionary.md](data-dictionary.md), [data-flow-privacy.md](data-flow-privacy.md).
- Эксплуатация: [scaling.md](scaling.md), [observability.md](observability.md), [../operations/deployment.md](../operations/deployment.md).
- Решения: [../adr/README.md](../adr/README.md).
