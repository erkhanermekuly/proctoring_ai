# Словарь данных (ТЗ §20, §32)

> Сгенерировано `docs/architecture/tools/gen_data_dictionary.py` по SQLAlchemy-моделям (2026-09-09); описания колонок — из докстрингов/комментариев моделей. Не редактировать вручную.

## Соглашения

- СУБД: MySQL 8.x (production), SQLite in-memory — только unit-тесты (ADR-005). Типы ниже — в компиляции под MySQL.
- Первичные ключи — UUID v4 в `CHAR(36)`/`VARCHAR(36)` (`IdMixin`), кроме `audit_logs.seq` (BIGINT AUTO_INCREMENT) (ADR-009).
- Все timestamps — `DATETIME(6)` в UTC (`UTCDateTime`); сервер — источник истины времени (§11, §17).
- JSON-колонки — `JSON` MySQL; перечисления — `VARCHAR` (без native ENUM).
- Имена ограничений — по конвенции `app/core/db.py::NAMING` (`ix_`, `uq_`, `ck_`, `fk_`, `pk_`).
- Все объектные таблицы имеют `organization_id` (кроме справочников RBAC и дочерних таблиц, изолируемых через родителя) — многоарендность (ADR-018).

## Сводка таблиц

| Таблица | Домен | Назначение | ТЗ |
|---|---|---|---|
| [`ai_models`](#ai_models) | admin | Реестр клиентских AI-моделей (model card: назначение, runtime, ограничения) | §10, §13, §20, §32 |
| [`audit_logs`](#audit_logs) | admin | Неизменяемый журнал действий с hash-chain (ADR-010) | §4, §20, §22, §28 |
| [`organizations`](#organizations) | auth | Организация = tenant. Все объектные данные изолированы по organization_id (ADR-018) | §4, §10, §20, §21 |
| [`permissions`](#permissions) | auth | Атомарные права вида `domain:action` (`app/core/rbac.py`) | §4, §20 |
| [`roles`](#roles) | auth | Роли RBAC (student, teacher, proctor, admin, committee, super_admin) | §4, §20 |
| [`ai_model_versions`](#ai_model_versions) | admin | Версии моделей: артефакт, SHA-256, метрики §37, пороги, поддерживаемые backends (ADR-007) | §10, §20, §22, §37 |
| [`ai_profiles`](#ai_profiles) | admin | Версионированные профили чувствительности Risk Engine (Low/Balanced/Strict/Custom) | §10, §15, §20, §27 |
| [`departments`](#departments) | auth | Подразделения организации (иерархия через parent_id) | §10, §20 |
| [`integration_connections`](#integration_connections) | admin | Подключения внешних систем через adapter layer (ADR-008) | §10, §19, §20 |
| [`localization_strings`](#localization_strings) | admin | Переопределение строк интерфейса по организации и локали | §10, §27 |
| [`retention_rules`](#retention_rules) | admin | Retention policy для evidence, identity capture, экспортов, аудита, событий, уведомлений | §10, §16, §21, §28 |
| [`role_permissions`](#role_permissions) | auth | Связь роль → permissions (заполняется bootstrap из ROLE_PERMISSIONS) | §4, §20 |
| [`system_settings`](#system_settings) | admin | Настройки key/value (глобальные и по организации) | §10, §20 |
| [`groups`](#groups) | auth | Учебные группы; синхронизируются из Platonus/LDAP/LMS | §10, §19, §20 |
| [`proctoring_policies`](#proctoring_policies) | admin | Глобальные/шаблонные/организационные политики прокторинга | §10, §12, §14, §16, §20, §23 |
| [`sync_jobs`](#sync_jobs) | admin | Задания синхронизации (Celery) с идемпотентным ключом и статистикой | §17, §19, §20 |
| [`users`](#users) | auth | Пользователи всех ролей; локальные (Argon2id) и внешние (LDAP/OIDC/SAML/Platonus) учётные записи | §4, §7, §12, §20, §22, §27 |
| [`courses`](#courses) | exam | Курсы/дисциплины преподавателя (могут импортироваться из Platonus) | §8, §19, §20 |
| [`group_members`](#group_members) | auth | Членство пользователей в группах | §10, §20 |
| [`notifications`](#notifications) | admin | Очередь уведомлений email/SMS/internal | §17, §19, §20 |
| [`refresh_tokens`](#refresh_tokens) | auth | Refresh-токены с ротацией и family_id для обнаружения повторного использования (ADR-011) | §22 |
| [`user_roles`](#user_roles) | auth | Назначение ролей пользователям (с аудитом: granted_by/granted_at) | §4, §20 |
| [`exams`](#exams) | exam | Экзамен: окно, длительность, попытки, рандомизация, режим прокторинга, политика, требования к браузеру | §5, §8, §11, §14, §20, §23 |
| [`question_banks`](#question_banks) | exam | Банки вопросов преподавателя | §8, §11, §20 |
| [`exam_assignments`](#exam_assignments) | exam | Назначения экзамена студенту или группе, индивидуальные окна и accommodations | §8, §20, §27 |
| [`exam_sections`](#exam_sections) | exam | Секции экзамена; random selection N из банка | §11, §20 |
| [`questions`](#questions) | exam | Вопросы всех типов ТЗ §11; конфигурация зависит от типа | §8, §11, §20 |
| [`answer_options`](#answer_options) | exam | Варианты ответа для choice/true-false/matching | §11, §20 |
| [`exam_section_questions`](#exam_section_questions) | exam | Вопросы секции с порядком и баллами | §11, §20 |
| [`exam_sessions`](#exam_sessions) | exam | Экзаменационная сессия (попытка): lifecycle §35, snapshot политики/профиля/версий моделей (ADR-014), offline-учёт, результат и риск | §11, §12, §20, §22, §23, §35 |
| [`consent_records`](#consent_records) | admin | Зафиксированные согласия/уведомления о политике обработки данных | §7, §12, §22 |
| [`identity_checks`](#identity_checks) | exam | Результаты face verification / liveness / периодической проверки | §12, §20 |
| [`incidents`](#incidents) | proctoring | Инцидент = группа близких событий одной family; lifecycle §35; объяснимые factors | §9, §15, §16, §20, §35 |
| [`risk_snapshots`](#risk_snapshots) | proctoring | Временной ряд session risk (точки таймлайна с объяснением) | §15, §20 |
| [`session_messages`](#session_messages) | proctoring | Сообщения проктора студенту (нейтральные формулировки) | §9, §18, §27 |
| [`session_risk`](#session_risk) | proctoring | Агрегированный текущий/пиковый риск сессии (1:1 с exam_sessions) | §15, §20, §27 |
| [`student_answers`](#student_answers) | exam | Текущий ответ студента на вопрос в сессии (версионируется) | §11, §20 |
| [`answer_revisions`](#answer_revisions) | exam | История изменений ответа: версия, client/server timestamp, идемпотентный ключ | §11, §20, §23 |
| [`appeals`](#appeals) | proctoring | Апелляции студентов по инциденту или результату | §4, §7, §20, §35 |
| [`incident_reviews`](#incident_reviews) | proctoring | Append-only история решений review (исходная запись не изменяется) | §9, §20, §28 |
| [`media_files`](#media_files) | proctoring | Метаданные объектов MinIO: evidence-клипы, identity capture, экспорт, файлы ответов (ADR-017) | §16, §20, §21 |
| [`proctoring_events`](#proctoring_events) | proctoring | Нормализованные события прокторинга (клиентские AI/browser/sensor, серверные, ручные) | §13, §14, §20, §23, §34 |
| [`incident_events`](#incident_events) | proctoring | Связь инцидент ↔ события (M:N) | §15, §20 |

## Соответствие группам таблиц ТЗ §20

| Группа по ТЗ §20 | Таблицы в коде |
|---|---|
| users, roles, permissions, user_roles | `users`, `roles`, `permissions`, `user_roles`, `role_permissions`, `refresh_tokens` |
| organizations, departments, groups | `organizations`, `departments`, `groups`, `group_members` |
| courses | `courses` |
| question_banks, questions, answer_options | `question_banks`, `questions`, `answer_options` |
| exams, exam_sections, exam_assignments | `exams`, `exam_sections`, `exam_section_questions`, `exam_assignments` |
| exam_sessions | `exam_sessions` |
| student_answers, answer_revisions | `student_answers`, `answer_revisions` |
| identity_checks | `identity_checks` |
| proctoring_events | `proctoring_events` |
| incidents, incident_events | `incidents`, `incident_events` |
| media_files | `media_files` |
| incident_reviews | `incident_reviews` |
| risk_snapshots, session_risk | `risk_snapshots`, `session_risk` |
| ai_models, ai_model_versions, ai_profiles | `ai_models`, `ai_model_versions`, `ai_profiles` |
| proctoring_policies, system_settings | `proctoring_policies`, `system_settings` |
| integration_connections, sync_jobs | `integration_connections`, `sync_jobs` |
| audit_logs | `audit_logs` |
| appeals | `appeals` |
| notifications | `notifications` |
| — (дополнительно к §20) | `session_messages`, `localization_strings`, `consent_records`, `retention_rules` |

Минимальные поля `proctoring_events` по §20 (`id, session_id, event_type, source, started_at, ended_at, confidence, quality_score, severity, model_version, payload_json, incident_id, created_at`) присутствуют полностью; добавлены `client_event_id`, `sequence_no`, `is_technical`, `detector`, `client_received_offset_ms`, `created_by`, `organization_id` (§13, §23).

## Перечисления

Все перечисления хранятся как `VARCHAR` (`native_enum=False`), чтобы миграции не зависели от MySQL ENUM.

| Перечисление | Значения | Где используется |
|---|---|---|
| `SessionStatus` | `CREATED`, `SYSTEM_CHECK`, `IDENTITY_CHECK`, `READY`, `IN_PROGRESS`, `TEMP_OFFLINE`, `SUBMITTING`, `COMPLETED`, `TERMINATED` | exam_sessions.status (§35) |
| `IncidentStatus` | `NEW`, `AUTO_GROUPED`, `NEEDS_REVIEW`, `CONFIRMED`, `REJECTED`, `INCONCLUSIVE`, `APPEALED`, `RESOLVED` | incidents.status (§35) |
| `ExamStatus` | `DRAFT`, `PUBLISHED`, `ARCHIVED` | exams.status |
| `AppealStatus` | `SUBMITTED`, `UNDER_REVIEW`, `ACCEPTED`, `REJECTED` | appeals.status |
| `MediaStatus` | `PENDING`, `UPLOADED`, `VERIFIED`, `FAILED`, `DELETED` | media_files.status |
| `ProctoringMode` | `MANUAL`, `HYBRID`, `FULL_AI`, `RECORDED_REVIEW` | exams.proctoring_mode, exam_sessions.proctoring_mode (§5) |
| `QuestionType` | `single_choice`, `multiple_choice`, `true_false`, `short_text`, `essay`, `numeric`, `matching`, `ordering`, `fill_in_the_blank`, `file_upload` | questions.question_type (§11) |
| `ResultsVisibility` | `immediately`, `after_review`, `after_window`, `hidden` | exams.results_visibility (§7) |
| `OfflinePolicy` | `continue`, `pause`, `terminate` | exams.offline_policy (§23) |
| `GradingStatus` | `NOT_GRADED`, `AUTO_GRADED`, `PENDING_MANUAL`, `GRADED` | exam_sessions.grading_status, student_answers.grading_status |
| `IdentityStatus` | `NOT_REQUIRED`, `PENDING`, `VERIFIED`, `RETRY`, `FAILED`, `SKIPPED` | exam_sessions.identity_status (§12) |

## Таблицы

### ai_models

**Назначение:** Реестр клиентских AI-моделей (model card: назначение, runtime, ограничения). **ТЗ:** §10, §13, §20, §32. **Модель:** `AIModel` (`app/models/admin.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `code` | `VARCHAR(64)` | нет | UK |  | Код: face_landmarker | face_embedder | object_detector | voice_activity | scene_quality |
| `name` | `VARCHAR(128)` | нет |  |  | Название |
| `task` | `VARCHAR(32)` | нет |  |  | face | object | audio | pose | identity |
| `vendor` | `VARCHAR(64)` | да |  |  | Поставщик (Google MediaPipe, ONNX, internal) |
| `runtime` | `VARCHAR(32)` | да |  |  | mediapipe | onnxruntime-web | webaudio |
| `description` | `TEXT` | да |  |  | Описание |
| `limitations` | `TEXT` | да |  |  | Ограничения модели (model card, §32) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_ai_models_code` (code)

### audit_logs

**Назначение:** Неизменяемый журнал действий с hash-chain (ADR-010). **ТЗ:** §4, §20, §22, §28. **Модель:** `AuditLog` (`app/models/admin.py`).

> Неизменяемый журнал (ТЗ §22): actor, action, object, old/new, IP/device, timestamp + hash-chain.

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `seq` | `BIGINT` | нет | PK |  | Автоинкрементный порядковый номер (PK); задаёт порядок цепочки |
| `organization_id` | `VARCHAR(36)` | да |  |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `actor_id` | `VARCHAR(36)` | да |  |  | Кто выполнил действие (`users.id`; NULL — система) |
| `actor_role` | `VARCHAR(32)` | да |  |  | Роль актора на момент действия |
| `action` | `VARCHAR(64)` | нет | IX |  | Действие `domain.action` (auth.login, incident.review, media.download …) |
| `object_type` | `VARCHAR(48)` | нет |  |  | Тип объекта (user, session, incident, media …) |
| `object_id` | `VARCHAR(64)` | да |  |  | ID объекта |
| `old_values` | `JSON` | да |  |  | Значения до изменения (секреты/PII вычищены `scrub`) |
| `new_values` | `JSON` | да |  |  | Значения после изменения |
| `details` | `JSON` | да |  |  | Дополнительные детали |
| `ip` | `VARCHAR(64)` | да |  |  | IP-адрес клиента (с учётом X-Forwarded-For от доверенного прокси) |
| `user_agent` | `VARCHAR(512)` | да |  |  | User-Agent клиента (обрезается до 512 символов) |
| `device` | `JSON` | да |  |  | Метаданные устройства (§22) |
| `correlation_id` | `VARCHAR(64)` | да |  |  | Correlation ID HTTP-запроса (§25) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `prev_hash` | `VARCHAR(64)` | да |  |  | `entry_hash` предыдущей записи той же организации (hash-chain, ADR-010) |
| `entry_hash` | `VARCHAR(64)` | нет |  |  | SHA-256(prev_hash + канонический JSON записи) — проверяется `verify_chain` |

Ограничения и составные индексы:
- INDEX `ix_audit_logs_org_created` (organization_id, created_at)
- INDEX `ix_audit_logs_actor` (actor_id, created_at)
- INDEX `ix_audit_logs_object` (object_type, object_id)

### organizations

**Назначение:** Организация = tenant. Все объектные данные изолированы по organization_id (ADR-018). **ТЗ:** §4, §10, §20, §21. **Модель:** `Organization` (`app/models/auth.py`).

> Организация = tenant (ТЗ §4 Super Admin, §21 object key tenant/{tenant_id}).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `name` | `VARCHAR(255)` | нет |  |  | Название |
| `slug` | `VARCHAR(64)` | нет | UK |  | Уникальный slug; используется при входе (multi-tenant) и в URL |
| `locale_default` | `VARCHAR(8)` | нет |  | `ru` | Язык интерфейса по умолчанию для организации |
| `timezone` | `VARCHAR(64)` | нет |  | `Asia/Almaty` | Часовой пояс отображения (хранение — всегда UTC) |
| `is_active` | `BOOL` | нет |  | `True` | Запись активна |
| `branding` | `JSON` | да |  |  | SaaS white-label: product_name, логотип, цвета (§10) |
| `limits` | `JSON` | да |  |  | Системные лимиты tenant (например concurrent sessions) — управляет Super Admin (§4) |
| `settings` | `JSON` | да |  |  | Прочие настройки организации (JSON) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_organizations_slug` (slug)

### permissions

**Назначение:** Атомарные права вида `domain:action` (`app/core/rbac.py`). **ТЗ:** §4, §20. **Модель:** `Permission` (`app/models/auth.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `code` | `VARCHAR(64)` | нет | UK |  | Код права `domain:action` (перечень — `Perm` в `app/core/rbac.py`) |
| `description` | `TEXT` | да |  |  | Описание |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_permissions_code` (code)

### roles

**Назначение:** Роли RBAC (student, teacher, proctor, admin, committee, super_admin). **ТЗ:** §4, §20. **Модель:** `Role` (`app/models/auth.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `code` | `VARCHAR(32)` | нет | UK |  | Код роли: student | teacher | proctor | admin | committee | super_admin |
| `name` | `VARCHAR(128)` | нет |  |  | Название роли (ru) |
| `description` | `TEXT` | да |  |  | Описание |
| `is_system` | `BOOL` | нет |  | `True` | Системная роль — не удаляется |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_roles_code` (code)

### ai_model_versions

**Назначение:** Версии моделей: артефакт, SHA-256, метрики §37, пороги, поддерживаемые backends (ADR-007). **ТЗ:** §10, §20, §22, §37. **Модель:** `AIModelVersion` (`app/models/admin.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `model_id` | `VARCHAR(36)` | нет | FK, IX → `ai_models.id (ON DELETE CASCADE)` |  | Модель (`ai_models.id`) |
| `version` | `VARCHAR(64)` | нет |  |  | Строка версии; фиксируется в `exam_sessions.model_versions` |
| `artifact_url` | `VARCHAR(1024)` | да |  |  | URL артефакта (раздаётся через `/models/{code}/{version}`) |
| `sha256` | `VARCHAR(64)` | да |  |  | SHA-256 артефакта |
| `size_bytes` | `BIGINT` | да |  |  | Размер артефакта |
| `metrics` | `JSON` | да |  |  | Precision / Recall / F1 / FPR / FNR по протоколу §37 |
| `thresholds` | `JSON` | да |  |  | Пороги детектора по умолчанию |
| `supported_backends` | `JSON` | да |  |  | webgpu | wasm | cpu (ADR-004) |
| `is_active` | `BOOL` | нет |  | `False` | Версия используется новыми сессиями |
| `released_at` | `DATETIME(6)` | да |  |  | Дата релиза |
| `notes` | `TEXT` | да |  |  | Примечания к версии |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_ai_model_versions_model_version` (model_id, version)

### ai_profiles

**Назначение:** Версионированные профили чувствительности Risk Engine (Low/Balanced/Strict/Custom). **ТЗ:** §10, §15, §20, §27. **Модель:** `AIProfile` (`app/models/admin.py`).

> Профиль чувствительности Risk Engine (Low/Balanced/Strict/Custom), версионирован (ТЗ §15).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | да | FK → `organizations.id (ON DELETE CASCADE)` |  | NULL = глобальный системный шаблон из `profiles.json` |
| `name` | `VARCHAR(128)` | нет |  |  | Название |
| `kind` | `VARCHAR(16)` | нет |  |  | low | balanced | strict | custom |
| `version` | `VARCHAR(64)` | нет |  |  | Версия профиля (например `balanced-1.0.0`) — version id по §15 |
| `rule_version` | `VARCHAR(64)` | да |  |  | Версия правил Risk Engine (`profiles.json.rule_version`, например `rules-1.0.0`) |
| `config` | `JSON` | нет |  |  | weights, technical_weights, gammas, levels, window_seconds, smoothing_alpha … (см. `profiles.json`) |
| `disabled_signals` | `JSON` | да |  |  | Отключённые сигналы (accommodations, §27) |
| `is_active` | `BOOL` | нет |  | `True` | Запись активна |
| `is_default` | `BOOL` | нет |  | `False` | Профиль по умолчанию для новых экзаменов |
| `created_by` | `VARCHAR(36)` | да |  |  | Автор версии (§15) |
| `change_note` | `TEXT` | да |  |  | Описание изменений версии |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- INDEX `ix_ai_profiles_org_kind` (organization_id, kind)

### departments

**Назначение:** Подразделения организации (иерархия через parent_id). **ТЗ:** §10, §20. **Модель:** `Department` (`app/models/auth.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `parent_id` | `VARCHAR(36)` | да | FK → `departments.id (ON DELETE SET NULL)` |  | Родительское подразделение (иерархия) |
| `name` | `VARCHAR(255)` | нет |  |  | Название |
| `code` | `VARCHAR(64)` | да |  |  | Код |
| `external_id` | `VARCHAR(128)` | да | IX |  | Идентификатор во внешней системе (Platonus/LDAP/LMS) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

### integration_connections

**Назначение:** Подключения внешних систем через adapter layer (ADR-008). **ТЗ:** §10, §19, §20. **Модель:** `IntegrationConnection` (`app/models/admin.py`).

> Подключение внешней системы через adapter layer (ТЗ §19, ADR-008).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `provider` | `VARCHAR(32)` | нет |  |  | platonus | moodle_lti | lms_rest | ldap | oidc | saml | smtp | sms (§19) |
| `name` | `VARCHAR(128)` | нет |  |  | Название |
| `config` | `JSON` | нет |  |  | Несекретная конфигурация адаптера (URL, realm, mapping полей) |
| `secret_ref` | `VARCHAR(255)` | да |  |  | Ссылка на секрет (Vault / Kubernetes Secret / env); сам секрет в БД не хранится (§22) |
| `is_enabled` | `BOOL` | нет |  | `True` | Подключение включено |
| `status` | `VARCHAR(16)` | нет |  | `unknown` | ok | error | unknown |
| `status_message` | `TEXT` | да |  |  | Последнее сообщение проверки/синхронизации |
| `last_sync_at` | `DATETIME(6)` | да |  |  | Последняя успешная синхронизация |
| `schedule_cron` | `VARCHAR(64)` | да |  |  | Cron-расписание автоматической синхронизации |
| `created_by` | `VARCHAR(36)` | да |  |  | Пользователь-инициатор (`users.id`, логическая ссылка без FK) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_integration_connections_org_provider_name` (organization_id, provider, name)

### localization_strings

**Назначение:** Переопределение строк интерфейса по организации и локали. **ТЗ:** §10, §27. **Модель:** `LocalizationString` (`app/models/admin.py`).

> Управление локализацией (ТЗ §10): переопределение строк интерфейса на уровне организации.

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | да | FK → `organizations.id (ON DELETE CASCADE)` |  | NULL = глобальное переопределение |
| `locale` | `VARCHAR(8)` | нет |  |  | Локаль интерфейса: ru | kk | en |
| `key` | `VARCHAR(255)` | нет |  |  | Ключ строки интерфейса |
| `value` | `TEXT` | нет |  |  | Перевод |
| `updated_by` | `VARCHAR(36)` | да |  |  | Кто последним изменил (`users.id`, логическая ссылка) |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_localization_strings_org_locale_key` (organization_id, locale, key)

### retention_rules

**Назначение:** Retention policy для evidence, identity capture, экспортов, аудита, событий, уведомлений. **ТЗ:** §10, §16, §21, §28. **Модель:** `RetentionRule` (`app/models/admin.py`).

> Retention policy медиа и журналов (ТЗ §10, §16, §21).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | да | FK → `organizations.id (ON DELETE CASCADE)` |  | NULL = глобальное правило |
| `target` | `VARCHAR(32)` | нет |  |  | evidence | identity_capture | exports | audit | events | notifications |
| `days` | `INTEGER` | нет |  |  | Срок хранения, дней |
| `keep_confirmed_incidents` | `BOOL` | нет |  | `True` | Не удалять evidence подтверждённых инцидентов |
| `legal_hold_days` | `INTEGER` | да |  |  | Срок удержания при legal hold |
| `updated_by` | `VARCHAR(36)` | да |  |  | Кто последним изменил (`users.id`, логическая ссылка) |
| `min_quality` | `FLOAT` | да |  |  | Порог качества: evidence ниже порога можно удалять раньше |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_retention_rules_org_target` (organization_id, target)

### role_permissions

**Назначение:** Связь роль → permissions (заполняется bootstrap из ROLE_PERMISSIONS). **ТЗ:** §4, §20. **Модель:** `RolePermission` (`app/models/auth.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `role_id` | `VARCHAR(36)` | нет | FK, IX → `roles.id (ON DELETE CASCADE)` |  | Роль (`roles.id`) |
| `permission_id` | `VARCHAR(36)` | нет | FK, IX → `permissions.id (ON DELETE CASCADE)` |  | Право (`permissions.id`) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_role_permissions_role_perm` (role_id, permission_id)

### system_settings

**Назначение:** Настройки key/value (глобальные и по организации). **ТЗ:** §10, §20. **Модель:** `SystemSetting` (`app/models/admin.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | да | FK → `organizations.id (ON DELETE CASCADE)` |  | NULL = глобальная настройка |
| `key` | `VARCHAR(128)` | нет | IX |  | Ключ настройки |
| `value` | `JSON` | да |  |  | Значение (JSON) |
| `is_secret` | `BOOL` | нет |  | `False` | Секретное значение — скрывается в API и логах |
| `updated_by` | `VARCHAR(36)` | да |  |  | Кто последним изменил (`users.id`, логическая ссылка) |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_system_settings_org_key` (organization_id, key)

### groups

**Назначение:** Учебные группы; синхронизируются из Platonus/LDAP/LMS. **ТЗ:** §10, §19, §20. **Модель:** `Group` (`app/models/auth.py`).

> Учебная группа (синхронизируется из Platonus/LDAP, ТЗ §19).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `department_id` | `VARCHAR(36)` | да | FK → `departments.id (ON DELETE SET NULL)` |  | Подразделение (`departments.id`) |
| `name` | `VARCHAR(255)` | нет |  |  | Название |
| `code` | `VARCHAR(64)` | нет |  |  | Код группы, уникален в организации |
| `external_id` | `VARCHAR(128)` | да | IX |  | Идентификатор во внешней системе (Platonus/LDAP/LMS) |
| `source` | `VARCHAR(32)` | нет |  | `local` | Источник записи: local | platonus | ldap | lms |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_groups_org_code` (organization_id, code)

### proctoring_policies

**Назначение:** Глобальные/шаблонные/организационные политики прокторинга. **ТЗ:** §10, §12, §14, §16, §20, §23. **Модель:** `ProctoringPolicy` (`app/models/admin.py`).

> Глобальные и шаблонные политики прокторинга (ТЗ §10).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | да | FK → `organizations.id (ON DELETE CASCADE)` |  | NULL = глобальный шаблон |
| `name` | `VARCHAR(128)` | нет |  |  | Название |
| `version` | `VARCHAR(64)` | нет |  |  | Версия политики; фиксируется в `exam_sessions.policy_version` |
| `is_template` | `BOOL` | нет |  | `False` | Шаблонная политика (копируется в организацию) |
| `is_default` | `BOOL` | нет |  | `False` | Политика по умолчанию |
| `mode` | `VARCHAR(24)` | нет |  | `HYBRID` | Режим прокторинга по умолчанию (§5) |
| `detectors` | `JSON` | нет |  |  | Включённые детекторы `{face_presence, multiple_faces, identity_drift, head_pose, gaze_proxy, phone_object, voice_activity, multiple_speakers, scene_quality, browser_guard, sensor_guard}` (§13) |
| `thresholds` | `JSON` | да |  |  | Пороги/длительности по детекторам (face_missing_seconds, phone_confirmation_seconds …) |
| `identity` | `JSON` | да |  |  | `{face_verification, liveness: passive|active, threshold, periodic_minutes, store_biometric_template}` (§12) |
| `evidence` | `JSON` | да |  |  | `{pre_seconds, post_seconds, retention_days, screen_clips, audio}` (§16) |
| `offline` | `JSON` | да |  |  | `{policy, grace_seconds, heartbeat_seconds}` (§23) |
| `browser` | `JSON` | да |  |  | `{require_fullscreen, require_screen_share, block_copy_paste, lockdown}` (§14) |
| `privacy` | `JSON` | да |  |  | `{notice_version, live_video_allowed, screen_monitoring}` (§9, §22) |
| `ai_profile_id` | `VARCHAR(36)` | да | FK → `ai_profiles.id (ON DELETE SET NULL)` |  | Профиль Risk Engine по умолчанию |
| `inference` | `JSON` | да |  |  | `{min_fps, max_fps, backend_preference}` (§13) |
| `created_by` | `VARCHAR(36)` | да |  |  | Пользователь-инициатор (`users.id`, логическая ссылка без FK) |
| `is_active` | `BOOL` | нет |  | `True` | Запись активна |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

### sync_jobs

**Назначение:** Задания синхронизации (Celery) с идемпотентным ключом и статистикой. **ТЗ:** §17, §19, §20. **Модель:** `SyncJob` (`app/models/admin.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `connection_id` | `VARCHAR(36)` | нет | FK → `integration_connections.id (ON DELETE CASCADE)` |  | Подключение (`integration_connections.id`) |
| `job_type` | `VARCHAR(48)` | нет |  |  | platonus.students | platonus.results | ldap.users | … |
| `status` | `VARCHAR(16)` | нет |  | `queued` | queued | running | done | failed |
| `celery_task_id` | `VARCHAR(64)` | да |  |  | ID задачи Celery |
| `idempotency_key` | `VARCHAR(64)` | да | UK |  | Ключ идемпотентности запуска (уникален, §17) |
| `requested_by` | `VARCHAR(36)` | да |  |  | Кто запустил (`users.id`) |
| `started_at` | `DATETIME(6)` | да |  |  | Начало, UTC |
| `finished_at` | `DATETIME(6)` | да |  |  | Завершение |
| `stats` | `JSON` | да |  |  | created / updated / skipped / errors |
| `error` | `TEXT` | да |  |  | Текст последней ошибки |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_sync_jobs_idempotency_key` (idempotency_key)
- INDEX `ix_sync_jobs_connection_started` (connection_id, started_at)

### users

**Назначение:** Пользователи всех ролей; локальные (Argon2id) и внешние (LDAP/OIDC/SAML/Platonus) учётные записи. **ТЗ:** §4, §7, §12, §20, §22, §27. **Модель:** `User` (`app/models/auth.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `department_id` | `VARCHAR(36)` | да | FK → `departments.id (ON DELETE SET NULL)` |  | Подразделение (`departments.id`) |
| `email` | `VARCHAR(255)` | нет | IX |  | Email; уникален в пределах организации (одинаковый email в разных организациях требует slug при входе) |
| `username` | `VARCHAR(128)` | да | IX |  | Логин — альтернатива email |
| `full_name` | `VARCHAR(255)` | нет |  |  | ФИО |
| `password_hash` | `VARCHAR(255)` | да |  |  | Argon2id-хэш пароля (§22); NULL для SSO/LDAP-учёток |
| `auth_provider` | `VARCHAR(32)` | нет |  | `local` | Провайдер аутентификации: local | ldap | oidc | saml | platonus |
| `external_id` | `VARCHAR(255)` | да |  |  | Subject / DN / ID пользователя во внешнем IdP или Platonus |
| `student_id` | `VARCHAR(64)` | да | IX |  | Номер зачётки / ID студента в Platonus |
| `locale` | `VARCHAR(8)` | нет |  | `ru` | Локаль интерфейса: ru | kk | en |
| `is_active` | `BOOL` | нет |  | `True` | Учётная запись активна; деактивированные не могут войти, их токены отклоняются |
| `mfa_enabled` | `BOOL` | нет |  | `False` | TOTP MFA включён (обязателен для admin/super_admin при MFA_REQUIRED_FOR_ADMIN, §22) |
| `mfa_secret` | `VARCHAR(64)` | да |  |  | Секрет TOTP (base32); чувствительное поле, не выводится в API |
| `mfa_recovery_hashes` | `JSON` | да |  |  | SHA-256 хэши одноразовых recovery-кодов |
| `reference_photo_media_id` | `VARCHAR(36)` | да |  |  | Эталонное фото для face verification (`media_files.id`, §12) |
| `biometric_consent_at` | `DATETIME(6)` | да |  |  | Время согласия на обработку биометрии (§12, §22) |
| `accommodations` | `JSON` | да |  |  | Особые условия: отключаемые gaze/behavior-правила, доп. время (§27) |
| `failed_logins` | `INTEGER` | нет |  | `0` | Неудачные входы подряд; после 8 — блокировка на 15 минут (`services/auth.py`) |
| `locked_until` | `DATETIME(6)` | да |  |  | Учётная запись заблокирована до указанного времени |
| `last_login_at` | `DATETIME(6)` | да |  |  | Последний успешный вход |
| `password_changed_at` | `DATETIME(6)` | да |  |  | Последняя смена пароля (при смене все refresh-токены отзываются) |
| `attributes` | `JSON` | да |  |  | Произвольные атрибуты из внешних систем (JSON) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_users_org_email` (organization_id, email)
- INDEX `ix_users_external` (auth_provider, external_id)

### courses

**Назначение:** Курсы/дисциплины преподавателя (могут импортироваться из Platonus). **ТЗ:** §8, §19, §20. **Модель:** `Course` (`app/models/exam.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `department_id` | `VARCHAR(36)` | да | FK → `departments.id (ON DELETE SET NULL)` |  | Подразделение (`departments.id`) |
| `code` | `VARCHAR(64)` | нет |  |  | Код курса, уникален в организации |
| `title` | `VARCHAR(255)` | нет |  |  | Заголовок |
| `description` | `TEXT` | да |  |  | Описание |
| `owner_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE RESTRICT)` |  | Владелец записи (`users.id`) |
| `external_id` | `VARCHAR(128)` | да | IX |  | ID дисциплины в Platonus |
| `is_archived` | `BOOL` | нет |  | `False` | Архивная запись (скрыта из списков) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_courses_org_code` (organization_id, code)

### group_members

**Назначение:** Членство пользователей в группах. **ТЗ:** §10, §20. **Модель:** `GroupMember` (`app/models/auth.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `group_id` | `VARCHAR(36)` | нет | FK, IX → `groups.id (ON DELETE CASCADE)` |  | Группа (`groups.id`) |
| `user_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE CASCADE)` |  | Пользователь (`users.id`) |
| `joined_at` | `DATETIME(6)` | нет |  | utcnow() | Дата включения в группу, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_group_members_group_user` (group_id, user_id)

### notifications

**Назначение:** Очередь уведомлений email/SMS/internal. **ТЗ:** §17, §19, §20. **Модель:** `Notification` (`app/models/admin.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `user_id` | `VARCHAR(36)` | да | FK → `users.id (ON DELETE CASCADE)` |  | Пользователь (`users.id`) |
| `channel` | `VARCHAR(16)` | нет |  |  | email | sms | internal (§19) |
| `template` | `VARCHAR(64)` | да |  |  | Ключ шаблона |
| `subject` | `VARCHAR(255)` | да |  |  | Тема (email) |
| `body` | `TEXT` | нет |  |  | Текст |
| `recipient` | `VARCHAR(255)` | да |  |  | Email/телефон для внешних каналов |
| `status` | `VARCHAR(16)` | нет |  | `pending` | pending | sent | failed | read |
| `payload` | `JSON` | да |  |  | Дополнительные данные (JSON) |
| `error` | `TEXT` | да |  |  | Текст последней ошибки |
| `attempts` | `INTEGER` | нет |  | `0` | Число попыток |
| `sent_at` | `DATETIME(6)` | да |  |  | Отправлено |
| `read_at` | `DATETIME(6)` | да |  |  | Прочитано (internal) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- INDEX `ix_notifications_user_created` (user_id, created_at)

### refresh_tokens

**Назначение:** Refresh-токены с ротацией и family_id для обнаружения повторного использования (ADR-011). **ТЗ:** §22. **Модель:** `RefreshToken` (`app/models/auth.py`).

> Refresh rotation с family_id для обнаружения повторного использования (ТЗ §22).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `user_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE CASCADE)` |  | Пользователь (`users.id`) |
| `family_id` | `VARCHAR(36)` | нет | IX |  | Семейство токенов одной цепочки ротации; при повторном использовании отозванного токена отзывается всё семейство |
| `token_hash` | `VARCHAR(64)` | нет | UK |  | SHA-256 сырого refresh token (сам токен не хранится) |
| `expires_at` | `DATETIME(6)` | нет |  |  | Срок действия (REFRESH_TOKEN_DAYS, по умолчанию 7 дней) |
| `revoked_at` | `DATETIME(6)` | да |  |  | Момент отзыва: ротация, logout, смена пароля или reuse detection |
| `replaced_by_id` | `VARCHAR(36)` | да |  |  | Токен, выданный при ротации вместо этого |
| `ip` | `VARCHAR(64)` | да |  |  | IP-адрес клиента (с учётом X-Forwarded-For от доверенного прокси) |
| `user_agent` | `VARCHAR(512)` | да |  |  | User-Agent клиента (обрезается до 512 символов) |
| `mfa_passed` | `BOOL` | нет |  | `False` | В цепочке пройдена MFA; наследуется в новый access token при refresh |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_refresh_tokens_token_hash` (token_hash)

### user_roles

**Назначение:** Назначение ролей пользователям (с аудитом: granted_by/granted_at). **ТЗ:** §4, §20. **Модель:** `UserRole` (`app/models/auth.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `user_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE CASCADE)` |  | Пользователь (`users.id`) |
| `role_id` | `VARCHAR(36)` | нет | FK, IX → `roles.id (ON DELETE CASCADE)` |  | Роль (`roles.id`) |
| `granted_by` | `VARCHAR(36)` | да |  |  | Кто назначил роль (`users.id`) |
| `granted_at` | `DATETIME(6)` | нет |  | utcnow() | Когда назначена роль |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_user_roles_user_role` (user_id, role_id)

### exams

**Назначение:** Экзамен: окно, длительность, попытки, рандомизация, режим прокторинга, политика, требования к браузеру. **ТЗ:** §5, §8, §11, §14, §20, §23. **Модель:** `Exam` (`app/models/exam.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `course_id` | `VARCHAR(36)` | да | FK, IX → `courses.id (ON DELETE SET NULL)` |  | Курс (`courses.id`) |
| `owner_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE RESTRICT)` |  | Владелец записи (`users.id`) |
| `title` | `VARCHAR(255)` | нет |  |  | Заголовок |
| `description` | `TEXT` | да |  |  | Описание |
| `instructions` | `TEXT` | да |  |  | Инструкции студенту |
| `rules_text` | `TEXT` | да |  |  | Правила экзамена, показываются перед стартом (§7) |
| `status` | `VARCHAR(32)` | нет | IX | `DRAFT` | DRAFT | PUBLISHED | ARCHIVED (`states.json.exam`) |
| `window_start` | `DATETIME(6)` | да |  |  | Начало окна доступности |
| `window_end` | `DATETIME(6)` | да |  |  | Конец окна доступности |
| `duration_minutes` | `INTEGER` | нет |  | `60` | Длительность попытки; серверный дедлайн = start + duration + extra_time |
| `max_attempts` | `INTEGER` | нет |  | `1` | Максимум попыток |
| `shuffle_questions` | `BOOL` | нет |  | `False` | Random order вопросов (§11) |
| `shuffle_options` | `BOOL` | нет |  | `False` | Random order вариантов ответа (§11) |
| `pass_score_percent` | `FLOAT` | да |  |  | Порог зачёта, % |
| `proctoring_mode` | `VARCHAR(32)` | нет |  | `HYBRID` | MANUAL | HYBRID | FULL_AI | RECORDED_REVIEW (§5) |
| `policy_id` | `VARCHAR(36)` | да | FK → `proctoring_policies.id (ON DELETE SET NULL)` |  | Политика прокторинга (`proctoring_policies.id`); копируется в snapshot сессии |
| `ai_profile_id` | `VARCHAR(36)` | да | FK → `ai_profiles.id (ON DELETE SET NULL)` |  | Профиль чувствительности Risk Engine (`ai_profiles.id`) |
| `detectors` | `JSON` | да |  |  | Переопределение набора детекторов для экзамена (§8) |
| `allowed_materials` | `JSON` | да |  |  | Разрешённые материалы (§8) |
| `allowed_urls` | `JSON` | да |  |  | Разрешённые URL (§8) |
| `results_visibility` | `VARCHAR(32)` | нет |  | `after_review` | Когда студент видит результат: immediately | after_review | after_window | hidden (§7) |
| `appeals_enabled` | `BOOL` | нет |  | `True` | Разрешена подача апелляций (§7) |
| `appeal_window_hours` | `INTEGER` | нет |  | `72` | Окно подачи апелляции после публикации результата, часов |
| `offline_policy` | `VARCHAR(32)` | нет |  | `continue` | Поведение при длительном offline: continue | pause | terminate (§23) |
| `offline_grace_seconds` | `INTEGER` | нет |  | `300` | Допустимая длительность offline до применения offline_policy |
| `require_identity` | `BOOL` | нет |  | `True` | Требуется идентификация перед стартом (§12) |
| `require_screen_share` | `BOOL` | нет |  | `True` | Требуется screen sharing (§7) |
| `require_fullscreen` | `BOOL` | нет |  | `True` | Требуется fullscreen (§14) |
| `require_camera` | `BOOL` | нет |  | `True` | Требуется камера |
| `require_mic` | `BOOL` | нет |  | `True` | Требуется микрофон |
| `block_copy_paste` | `BOOL` | нет |  | `True` | Фиксировать COPY_PASTE как событие (§14) |
| `lockdown_level` | `VARCHAR(16)` | нет |  | `web` | web | seb — уровень lockdown (SEB — будущая версия, §14) |
| `external_id` | `VARCHAR(128)` | да | IX |  | ID экзамена в Platonus/LMS |
| `version` | `INTEGER` | нет |  | `1` | Версия экзамена |
| `published_at` | `DATETIME(6)` | да |  |  | Момент публикации |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

### question_banks

**Назначение:** Банки вопросов преподавателя. **ТЗ:** §8, §11, §20. **Модель:** `QuestionBank` (`app/models/exam.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `course_id` | `VARCHAR(36)` | да | FK, IX → `courses.id (ON DELETE SET NULL)` |  | Курс (`courses.id`) |
| `owner_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE RESTRICT)` |  | Владелец записи (`users.id`) |
| `title` | `VARCHAR(255)` | нет |  |  | Заголовок |
| `description` | `TEXT` | да |  |  | Описание |
| `categories` | `JSON` | да |  |  | Список категорий вопросов банка (JSON) |
| `is_archived` | `BOOL` | нет |  | `False` | Архивная запись (скрыта из списков) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

### exam_assignments

**Назначение:** Назначения экзамена студенту или группе, индивидуальные окна и accommodations. **ТЗ:** §8, §20, §27. **Модель:** `ExamAssignment` (`app/models/exam.py`).

> Назначение экзамена студенту или группе (ТЗ §8).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `exam_id` | `VARCHAR(36)` | нет | FK → `exams.id (ON DELETE CASCADE)` |  | Экзамен (`exams.id`) |
| `user_id` | `VARCHAR(36)` | да | FK → `users.id (ON DELETE CASCADE)` |  | Студент (NULL при назначении группе) |
| `group_id` | `VARCHAR(36)` | да | FK → `groups.id (ON DELETE CASCADE)` |  | Группа (NULL при индивидуальном назначении) |
| `assigned_by` | `VARCHAR(36)` | да |  |  | Кто назначил (`users.id`) |
| `window_start` | `DATETIME(6)` | да |  |  | Индивидуальное окно (переопределяет окно экзамена) |
| `window_end` | `DATETIME(6)` | да |  |  | Индивидуальное окно (переопределяет окно экзамена) |
| `max_attempts` | `INTEGER` | да |  |  | Индивидуальный лимит попыток |
| `extra_time_minutes` | `INTEGER` | нет |  | `0` | Дополнительное время (accommodations, §27) |
| `accommodations` | `JSON` | да |  |  | Особые условия: disabled_detectors и т.п. (§27) |
| `proctor_ids` | `JSON` | да |  |  | Назначенные прокторы (`users.id[]`) |
| `is_active` | `BOOL` | нет |  | `True` | Запись активна |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- INDEX `ix_exam_assignments_exam_group` (exam_id, group_id)
- INDEX `ix_exam_assignments_exam_user` (exam_id, user_id)

### exam_sections

**Назначение:** Секции экзамена; random selection N из банка. **ТЗ:** §11, §20. **Модель:** `ExamSection` (`app/models/exam.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `exam_id` | `VARCHAR(36)` | нет | FK, IX → `exams.id (ON DELETE CASCADE)` |  | Экзамен (`exams.id`) |
| `title` | `VARCHAR(255)` | нет |  |  | Заголовок |
| `order_index` | `INTEGER` | нет |  | `0` | Порядок отображения |
| `bank_id` | `VARCHAR(36)` | да | FK → `question_banks.id (ON DELETE SET NULL)` |  | Банк — источник вопросов секции |
| `random_count` | `INTEGER` | да |  |  | Random selection: сколько вопросов выбрать из секции (NULL = все) |
| `shuffle_questions` | `BOOL` | да |  |  | Переопределение shuffle для секции (NULL = как в экзамене) |
| `points_override` | `FLOAT` | да |  |  | Баллы за каждый вопрос секции (переопределяет default_points) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

### questions

**Назначение:** Вопросы всех типов ТЗ §11; конфигурация зависит от типа. **ТЗ:** §8, §11, §20. **Модель:** `Question` (`app/models/exam.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `bank_id` | `VARCHAR(36)` | нет | FK, IX → `question_banks.id (ON DELETE CASCADE)` |  | Банк вопросов (`question_banks.id`) |
| `question_type` | `VARCHAR(32)` | нет |  |  | Тип вопроса `QuestionType` (§11) |
| `text` | `TEXT` | нет |  |  | Текст вопроса |
| `explanation` | `TEXT` | да |  |  | Пояснение к правильному ответу |
| `category` | `VARCHAR(128)` | да | IX |  | Категория (§8) |
| `tags` | `JSON` | да |  |  | Теги (JSON-массив) |
| `difficulty` | `INTEGER` | нет |  | `3` | Сложность 1..5 |
| `default_points` | `FLOAT` | нет |  | `1.0` | Баллы по умолчанию |
| `config` | `JSON` | да |  |  | Конфигурация по типу: numeric {answer, tolerance}; short_text {accepted_answers, case_sensitive}; matching {pairs:[{left,right}]}; ordering {items} (правильный порядок = порядок items); fill_in_the_blank {blanks:[{key, accepted}]}; file_upload {allowed_extensions, max_size_mb}; essay {min_words} |
| `media_file_id` | `VARCHAR(36)` | да |  |  | Вложение вопроса с изображением/файлом (`media_files.id`) |
| `media_url` | `VARCHAR(1024)` | да |  |  | URL вложения (альтернатива media_file_id) |
| `version` | `INTEGER` | нет |  | `1` | Версия вопроса; увеличивается при правке |
| `is_active` | `BOOL` | нет |  | `True` | Запись активна |
| `created_by` | `VARCHAR(36)` | да |  |  | Пользователь-инициатор (`users.id`, логическая ссылка без FK) |
| `stats` | `JSON` | да |  |  | Качество вопроса: p-value, discrimination (§8) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- INDEX `ix_questions_bank_type` (bank_id, question_type)

### answer_options

**Назначение:** Варианты ответа для choice/true-false/matching. **ТЗ:** §11, §20. **Модель:** `AnswerOption` (`app/models/exam.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `question_id` | `VARCHAR(36)` | нет | FK, IX → `questions.id (ON DELETE CASCADE)` |  | Вопрос (`questions.id`) |
| `text` | `TEXT` | нет |  |  | Текст варианта |
| `is_correct` | `BOOL` | нет |  | `False` | Правильный вариант (не отдаётся студенту) |
| `order_index` | `INTEGER` | нет |  | `0` | Порядок отображения |
| `match_key` | `VARCHAR(64)` | да |  |  | Ключ пары для matching |
| `payload` | `JSON` | да |  |  | Дополнительные данные варианта (изображение и т.п.) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

### exam_section_questions

**Назначение:** Вопросы секции с порядком и баллами. **ТЗ:** §11, §20. **Модель:** `ExamSectionQuestion` (`app/models/exam.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `section_id` | `VARCHAR(36)` | нет | FK, IX → `exam_sections.id (ON DELETE CASCADE)` |  | Секция (`exam_sections.id`) |
| `question_id` | `VARCHAR(36)` | нет | FK, IX → `questions.id (ON DELETE CASCADE)` |  | Вопрос (`questions.id`) |
| `order_index` | `INTEGER` | нет |  | `0` | Порядок отображения |
| `points` | `FLOAT` | да |  |  | Баллы за вопрос в секции (NULL = default_points) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_exam_section_questions_section_question` (section_id, question_id)

### exam_sessions

**Назначение:** Экзаменационная сессия (попытка): lifecycle §35, snapshot политики/профиля/версий моделей (ADR-014), offline-учёт, результат и риск. **ТЗ:** §11, §12, §20, §22, §23, §35. **Модель:** `ExamSession` (`app/models/exam.py`).

> Сессия экзамена; lifecycle по ТЗ §35.

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `exam_id` | `VARCHAR(36)` | нет | FK → `exams.id (ON DELETE CASCADE)` |  | Экзамен (`exams.id`) |
| `user_id` | `VARCHAR(36)` | нет | FK → `users.id (ON DELETE CASCADE)` |  | Пользователь (`users.id`) |
| `assignment_id` | `VARCHAR(36)` | да | FK → `exam_assignments.id (ON DELETE SET NULL)` |  | Назначение, по которому создана сессия |
| `attempt_no` | `INTEGER` | нет |  | `1` | Номер попытки; уникален для пары exam+user |
| `status` | `VARCHAR(32)` | нет | IX | `CREATED` | Состояние lifecycle §35 (`states.json.session`) |
| `proctoring_mode` | `VARCHAR(32)` | нет |  | `HYBRID` | Режим прокторинга, зафиксированный на момент старта |
| `started_at` | `DATETIME(6)` | да |  |  | Фактический старт (переход в IN_PROGRESS) |
| `deadline_at` | `DATETIME(6)` | да |  |  | Серверный дедлайн — источник истины для таймера (§11, §23) |
| `submitted_at` | `DATETIME(6)` | да |  |  | Момент отправки (SUBMITTING) |
| `completed_at` | `DATETIME(6)` | да |  |  | Момент завершения (COMPLETED) |
| `terminated_at` | `DATETIME(6)` | да |  |  | Момент принудительного завершения (TERMINATED) |
| `terminated_by` | `VARCHAR(36)` | да |  |  | Кто завершил: проктор/система (`users.id` или NULL) |
| `termination_reason` | `VARCHAR(255)` | да |  |  | Причина завершения |
| `question_order` | `JSON` | да |  |  | Snapshot выбранных вопросов и порядка `[{question_id, section_id, points, position}]`; детерминирован по session.id (`services/randomization.py`) |
| `option_orders` | `JSON` | да |  |  | Snapshot порядка вариантов по вопросу `{question_id: [...]}` |
| `policy_snapshot` | `JSON` | да |  |  | Копия политики прокторинга на момент старта (§22, ADR-014) |
| `ai_profile_snapshot` | `JSON` | да |  |  | Копия AI-профиля (веса/пороги) на момент старта (ADR-014) |
| `model_versions` | `JSON` | да |  |  | Версии клиентских AI-моделей `{code: version}` (§22, ADR-014) |
| `policy_version` | `VARCHAR(64)` | да |  |  | Версия политики на момент старта |
| `ai_profile_version` | `VARCHAR(64)` | да |  |  | Версия AI-профиля на момент старта |
| `consent_version` | `VARCHAR(64)` | да |  |  | Версия privacy notice, принятая студентом (§7) |
| `consent_accepted_at` | `DATETIME(6)` | да |  |  | Момент принятия privacy notice |
| `system_check` | `JSON` | да |  |  | Результаты system check: камера, микрофон, браузер, экран, сеть, производительность, backend AI (§7) |
| `identity_status` | `VARCHAR(32)` | нет |  | `PENDING` | NOT_REQUIRED | PENDING | VERIFIED | RETRY | FAILED | SKIPPED (§12) |
| `sensor_status` | `JSON` | да |  |  | Последний статус сенсоров: camera, mic, screen_share, network, fullscreen, ai_backend, ai_fps, ai_fallback, quality (§9, §27) |
| `last_heartbeat_at` | `DATETIME(6)` | да |  |  | Последний heartbeat (интервал ~10 с; offline после 30 с, §23) |
| `last_event_seq` | `INTEGER` | нет |  | `0` | Последний подтверждённый sequence number событий клиента (§23) |
| `offline_since` | `DATETIME(6)` | да |  |  | Начало текущего offline-периода (TEMP_OFFLINE) |
| `offline_seconds_total` | `INTEGER` | нет |  | `0` | Суммарное время offline за сессию |
| `reconnect_count` | `INTEGER` | нет |  | `0` | Число переподключений |
| `client_info` | `JSON` | да |  |  | Браузер, ОС, GPU/WASM backend, устройство (§13, §29) |
| `ip` | `VARCHAR(64)` | да |  |  | IP-адрес клиента (с учётом X-Forwarded-For от доверенного прокси) |
| `user_agent` | `VARCHAR(512)` | да |  |  | User-Agent клиента (обрезается до 512 символов) |
| `score` | `FLOAT` | да |  |  | Набранные баллы |
| `max_score` | `FLOAT` | да |  |  | Максимум баллов |
| `grading_status` | `VARCHAR(32)` | нет |  | `NOT_GRADED` | NOT_GRADED | AUTO_GRADED | PENDING_MANUAL | GRADED |
| `risk_score` | `FLOAT` | нет |  | `0.0` | Текущий/итоговый session risk (кэш `session_risk.score`) |
| `risk_level` | `VARCHAR(16)` | нет |  | `low` | low | medium | high |
| `technical_score` | `FLOAT` | нет |  | `0.0` | Технический риск (CAMERA_LOST, NETWORK_LOST…), отделён от academic (§15) |
| `extra_time_minutes` | `INTEGER` | нет |  | `0` | Дополнительное время, учтённое в deadline_at |
| `results_released_at` | `DATETIME(6)` | да |  |  | Момент публикации результата студенту |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_exam_sessions_attempt` (exam_id, user_id, attempt_no)
- INDEX `ix_exam_sessions_user_exam` (user_id, exam_id)
- INDEX `ix_exam_sessions_exam_status` (exam_id, status)

### consent_records

**Назначение:** Зафиксированные согласия/уведомления о политике обработки данных. **ТЗ:** §7, §12, §22. **Модель:** `ConsentRecord` (`app/models/admin.py`).

> Зафиксированное согласие/уведомление о политике обработки данных (ТЗ §7, §22).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `user_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE CASCADE)` |  | Пользователь (`users.id`) |
| `session_id` | `VARCHAR(36)` | да | FK, IX → `exam_sessions.id (ON DELETE CASCADE)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `notice_version` | `VARCHAR(64)` | нет |  |  | Версия privacy notice (§7) |
| `scopes` | `JSON` | да |  |  | Области согласия: camera, mic, screen, biometric |
| `accepted` | `BOOL` | нет |  | `True` | Согласие дано / уведомление показано |
| `ip` | `VARCHAR(64)` | да |  |  | IP-адрес клиента (с учётом X-Forwarded-For от доверенного прокси) |
| `user_agent` | `VARCHAR(512)` | да |  |  | User-Agent клиента (обрезается до 512 символов) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

### identity_checks

**Назначение:** Результаты face verification / liveness / периодической проверки. **ТЗ:** §12, §20. **Модель:** `IdentityCheck` (`app/models/exam.py`).

> Результат face verification / liveness (ТЗ §12): model_version, confidence, quality_score, timestamp.

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `session_id` | `VARCHAR(36)` | нет | FK, IX → `exam_sessions.id (ON DELETE CASCADE)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `user_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE CASCADE)` |  | Пользователь (`users.id`) |
| `check_type` | `VARCHAR(32)` | нет |  |  | face_verify | liveness_passive | liveness_active | periodic |
| `result` | `VARCHAR(16)` | нет |  |  | passed | failed | retry | skipped (низкое качество → retry, а не нарушение, §12) |
| `confidence` | `FLOAT` | да |  |  | Уверенность детектора/модели, 0..1 |
| `quality_score` | `FLOAT` | да |  |  | Качество кадра/сигнала, 0..1 (низкое качество снижает confidence, а не повышает риск — §15) |
| `threshold` | `FLOAT` | да |  |  | Порог verification, действовавший при проверке |
| `model_version` | `VARCHAR(64)` | да |  |  | Версия AI-модели, выдавшей результат (§12, §13) |
| `challenge` | `JSON` | да |  |  | Активный challenge (blink | turn_left | look_up …) и его результат |
| `reference_media_id` | `VARCHAR(36)` | да |  |  | Эталонное фото (`media_files.id`) |
| `capture_media_id` | `VARCHAR(36)` | да |  |  | Снимок проверки (`media_files.id`) |
| `reason` | `VARCHAR(255)` | да |  |  | Причина retry/failed: low_light | low_quality | … |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

### incidents

**Назначение:** Инцидент = группа близких событий одной family; lifecycle §35; объяснимые factors. **ТЗ:** §9, §15, §16, §20, §35. **Модель:** `Incident` (`app/models/proctoring.py`).

> Инцидент = группа близких событий; lifecycle по ТЗ §35.

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `session_id` | `VARCHAR(36)` | нет | FK → `exam_sessions.id (ON DELETE CASCADE)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `exam_id` | `VARCHAR(36)` | нет | FK, IX → `exams.id (ON DELETE CASCADE)` |  | Экзамен (`exams.id`) |
| `incident_type` | `VARCHAR(48)` | нет |  |  | Основной event_type группы |
| `family` | `VARCHAR(32)` | да |  |  | Family событий по каталогу: face, attention, objects, audio, browser_focus, screen, input, device, network, quality, manual |
| `status` | `VARCHAR(24)` | нет |  | `NEW` | Lifecycle §35 (`states.json.incident`) |
| `severity` | `VARCHAR(16)` | нет |  |  | Итоговая severity (с учётом эскалации и override) |
| `base_severity` | `VARCHAR(16)` | да |  |  | Severity до эскалации |
| `is_technical` | `BOOL` | нет |  | `False` | Технический инцидент (все события technical) |
| `escalated` | `BOOL` | нет |  | `False` | Severity повышена из-за сочетания независимых сигналов (§15) |
| `started_at` | `DATETIME(6)` | нет |  |  | Начало, UTC |
| `ended_at` | `DATETIME(6)` | да |  |  | Окончание, UTC |
| `summary` | `TEXT` | да |  |  | Краткое описание для проктора |
| `factors` | `JSON` | да |  |  | Contributing signals `{event_type: count}` — объяснимость (§15, §27) |
| `risk_contribution` | `FLOAT` | нет |  | `0.0` | Вклад инцидента в session risk |
| `max_confidence` | `FLOAT` | да |  |  | Максимальная confidence событий группы |
| `mean_quality` | `FLOAT` | да |  |  | Средняя quality событий группы |
| `created_by` | `VARCHAR(36)` | да |  |  | NULL = создан автоматически (AI), иначе проктор |
| `source` | `VARCHAR(16)` | нет |  | `auto` | auto | manual |
| `escalated_to` | `VARCHAR(16)` | да |  |  | teacher | committee (§9) |
| `escalated_by` | `VARCHAR(36)` | да |  |  | Кто эскалировал (`users.id`) |
| `escalated_at` | `DATETIME(6)` | да |  |  | Когда эскалирован |
| `last_decision` | `VARCHAR(16)` | да |  |  | Последнее решение review |
| `last_reviewed_at` | `DATETIME(6)` | да |  |  | Время последнего review |
| `evidence_expected` | `BOOL` | нет |  | `False` | Ожидается загрузка evidence-клипа с клиента |
| `group_key` | `VARCHAR(64)` | да |  |  | Ключ авто-группировки Risk Engine (`family:index`) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- INDEX `ix_incidents_session_status` (session_id, status)
- INDEX `ix_incidents_org_status` (organization_id, status)

### risk_snapshots

**Назначение:** Временной ряд session risk (точки таймлайна с объяснением). **ТЗ:** §15, §20. **Модель:** `RiskSnapshot` (`app/models/proctoring.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `session_id` | `VARCHAR(36)` | нет | FK → `exam_sessions.id (ON DELETE CASCADE)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `at` | `DATETIME(6)` | нет |  |  | Момент оценки |
| `score` | `FLOAT` | нет |  |  | Сглаженный (EMA) риск |
| `raw_score` | `FLOAT` | нет |  |  | Мгновенный риск до сглаживания |
| `level` | `VARCHAR(16)` | нет |  |  | Уровень риска: low | medium | high |
| `technical_score` | `FLOAT` | нет |  | `0.0` | Технический риск (CAMERA_LOST, NETWORK_LOST…), отделён от academic (§15) |
| `contributions` | `JSON` | да |  |  | Вклады сигналов `[{signal, s, q, w, contribution, event_ids}]` |
| `interactions` | `JSON` | да |  |  | Вклады сочетаний `[{signals, gamma, contribution}]` |
| `profile_version` | `VARCHAR(64)` | да |  |  | Версия AI-профиля (например `balanced-1.0.0`) |
| `rule_version` | `VARCHAR(64)` | да |  |  | Версия правил Risk Engine (`profiles.json.rule_version`, например `rules-1.0.0`) |
| `source` | `VARCHAR(16)` | нет |  | `server` | server | client (локальный risk score клиента) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- INDEX `ix_risk_snapshots_session_at` (session_id, at)

### session_messages

**Назначение:** Сообщения проктора студенту (нейтральные формулировки). **ТЗ:** §9, §18, §27. **Модель:** `SessionMessage` (`app/models/proctoring.py`).

> Сообщения проктора студенту (ТЗ §9) — нейтральные формулировки (ТЗ §27).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `session_id` | `VARCHAR(36)` | нет | FK, IX → `exam_sessions.id (ON DELETE CASCADE)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `sender_id` | `VARCHAR(36)` | да |  |  | Отправитель (`users.id`, NULL для системных) |
| `sender_role` | `VARCHAR(32)` | да |  |  | Роль отправителя |
| `kind` | `VARCHAR(16)` | нет |  | `warning` | warning | info | system |
| `text` | `TEXT` | нет |  |  | Текст — нейтральная формулировка без обвинений (§27) |
| `locale` | `VARCHAR(8)` | да |  |  | Локаль интерфейса: ru | kk | en |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `delivered_at` | `DATETIME(6)` | да |  |  | Доставлено по WebSocket |
| `read_at` | `DATETIME(6)` | да |  |  | Прочитано студентом |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

### session_risk

**Назначение:** Агрегированный текущий/пиковый риск сессии (1:1 с exam_sessions). **ТЗ:** §15, §20, §27. **Модель:** `SessionRisk` (`app/models/proctoring.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `session_id` | `VARCHAR(36)` | нет | FK, UK → `exam_sessions.id (ON DELETE CASCADE)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `score` | `FLOAT` | нет |  | `0.0` | Текущий сглаженный риск |
| `peak_score` | `FLOAT` | нет |  | `0.0` | Максимум за сессию (для завершённых — reference=peak) |
| `level` | `VARCHAR(16)` | нет |  | `low` | Уровень риска: low | medium | high |
| `academic_score` | `FLOAT` | нет |  | `0.0` | Academic-риск (без технических событий) |
| `technical_score` | `FLOAT` | нет |  | `0.0` | Технический риск (CAMERA_LOST, NETWORK_LOST…), отделён от academic (§15) |
| `top_factors` | `JSON` | да |  |  | Топ contributing signals для UI проктора (§27) |
| `incident_counts` | `JSON` | да |  |  | Число инцидентов по статусам/типам |
| `confirmed_incidents` | `INTEGER` | нет |  | `0` | Подтверждённых инцидентов |
| `rejected_incidents` | `INTEGER` | нет |  | `0` | Отклонённых инцидентов (исключены из риска) |
| `profile_version` | `VARCHAR(64)` | да |  |  | Версия AI-профиля (например `balanced-1.0.0`) |
| `rule_version` | `VARCHAR(64)` | да |  |  | Версия правил Risk Engine (`profiles.json.rule_version`, например `rules-1.0.0`) |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_session_risk_session_id` (session_id)

### student_answers

**Назначение:** Текущий ответ студента на вопрос в сессии (версионируется). **ТЗ:** §11, §20. **Модель:** `StudentAnswer` (`app/models/exam.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `session_id` | `VARCHAR(36)` | нет | FK, IX → `exam_sessions.id (ON DELETE CASCADE)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `question_id` | `VARCHAR(36)` | нет | FK, IX → `questions.id (ON DELETE CASCADE)` |  | Вопрос (`questions.id`) |
| `answer` | `JSON` | да |  |  | Текущее значение ответа (JSON; формат зависит от типа вопроса) |
| `version` | `INTEGER` | нет |  | `0` | Версия ответа; увеличивается при каждом изменении (§11) |
| `is_final` | `BOOL` | нет |  | `False` | Ответ зафиксирован финальной отправкой; изменение — только `results:override` с аудитом (§11) |
| `auto_score` | `FLOAT` | да |  |  | Автоматическая оценка |
| `manual_score` | `FLOAT` | да |  |  | Ручная оценка |
| `max_points` | `FLOAT` | нет |  | `1.0` | Максимум баллов за вопрос в сессии |
| `grading_status` | `VARCHAR(32)` | нет |  | `NOT_GRADED` | NOT_GRADED | AUTO_GRADED | PENDING_MANUAL | GRADED |
| `graded_by` | `VARCHAR(36)` | да |  |  | Кто оценил (`users.id`) |
| `graded_at` | `DATETIME(6)` | да |  |  | Когда оценён |
| `grader_comment` | `TEXT` | да |  |  | Комментарий проверяющего |
| `last_client_timestamp` | `DATETIME(6)` | да |  |  | Время последнего изменения по часам клиента |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_student_answers_session_question` (session_id, question_id)

### answer_revisions

**Назначение:** История изменений ответа: версия, client/server timestamp, идемпотентный ключ. **ТЗ:** §11, §20, §23. **Модель:** `AnswerRevision` (`app/models/exam.py`).

> История изменений ответа: версия, client/server timestamp, идемпотентный ключ (ТЗ §11, §23).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `answer_id` | `VARCHAR(36)` | нет | FK, IX → `student_answers.id (ON DELETE CASCADE)` |  | Ответ (`student_answers.id`) |
| `version` | `INTEGER` | нет |  |  | Версия записи |
| `idempotency_key` | `VARCHAR(64)` | нет |  |  | Ключ идемпотентности autosave (уникален; повтор возвращает ту же ревизию, ADR-009) |
| `client_timestamp` | `DATETIME(6)` | да |  |  | Время изменения по часам клиента |
| `server_timestamp` | `DATETIME(6)` | нет |  |  | Серверное время фиксации — источник истины (§11) |
| `source` | `VARCHAR(16)` | нет |  | `online` | online | offline_sync | admin |
| `actor_id` | `VARCHAR(36)` | да |  |  | Кто внёс изменение (студент или администратор при override) |
| `reason` | `TEXT` | да |  |  | Обоснование административного изменения после финальной отправки (§11) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_answer_revisions_idempotency_key` (idempotency_key)
- UNIQUE `uq_answer_revisions_answer_version` (answer_id, version)

### appeals

**Назначение:** Апелляции студентов по инциденту или результату. **ТЗ:** §4, §7, §20, §35. **Модель:** `Appeal` (`app/models/proctoring.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `session_id` | `VARCHAR(36)` | нет | FK, IX → `exam_sessions.id (ON DELETE CASCADE)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `incident_id` | `VARCHAR(36)` | да | FK → `incidents.id (ON DELETE SET NULL)` |  | Оспариваемый инцидент (NULL = апелляция на результат в целом) |
| `student_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE CASCADE)` |  | Студент-заявитель (`users.id`) |
| `reason` | `TEXT` | нет |  |  | Обоснование студента |
| `status` | `VARCHAR(16)` | нет | IX | `SUBMITTED` | SUBMITTED | UNDER_REVIEW | ACCEPTED | REJECTED (`states.json.appeal`) |
| `decision_comment` | `TEXT` | да |  |  | Комментарий комиссии |
| `decided_by` | `VARCHAR(36)` | да |  |  | Член комиссии (`users.id`) |
| `decided_at` | `DATETIME(6)` | да |  |  | Время решения |
| `attachments` | `JSON` | да |  |  | `media_id` приложенных файлов (answer_file) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

### incident_reviews

**Назначение:** Append-only история решений review (исходная запись не изменяется). **ТЗ:** §9, §20, §28. **Модель:** `IncidentReview` (`app/models/proctoring.py`).

> Append-only история review; исходная запись не изменяется (ТЗ §9, §28).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `incident_id` | `VARCHAR(36)` | нет | FK, IX → `incidents.id (ON DELETE CASCADE)` |  | Инцидент (`incidents.id`) |
| `reviewer_id` | `VARCHAR(36)` | нет | FK, IX → `users.id (ON DELETE RESTRICT)` |  | Проверяющий (`users.id`) |
| `reviewer_role` | `VARCHAR(32)` | да |  |  | Роль проверяющего на момент решения |
| `decision` | `VARCHAR(16)` | нет |  |  | CONFIRMED | REJECTED | INCONCLUSIVE | ESCALATED | RESOLVED |
| `previous_status` | `VARCHAR(24)` | нет |  |  | Статус инцидента до решения |
| `new_status` | `VARCHAR(24)` | нет |  |  | Статус инцидента после решения |
| `comment` | `TEXT` | да |  |  | Комментарий проверяющего |
| `severity_override` | `VARCHAR(16)` | да |  |  | Переопределённая severity |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

### media_files

**Назначение:** Метаданные объектов MinIO: evidence-клипы, identity capture, экспорт, файлы ответов (ADR-017). **ТЗ:** §16, §20, §21. **Модель:** `MediaFile` (`app/models/proctoring.py`).

> Метаданные объекта MinIO (ТЗ §16, §20, §21): SHA-256, codec, duration, size, timestamps.

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `exam_id` | `VARCHAR(36)` | да | FK → `exams.id (ON DELETE SET NULL)` |  | Экзамен (`exams.id`) |
| `session_id` | `VARCHAR(36)` | да | FK → `exam_sessions.id (ON DELETE SET NULL)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `incident_id` | `VARCHAR(36)` | да | FK, IX → `incidents.id (ON DELETE SET NULL)` |  | Инцидент (`incidents.id`) |
| `owner_id` | `VARCHAR(36)` | да |  |  | Владелец (студент для evidence/answer_file) |
| `media_kind` | `VARCHAR(24)` | нет |  |  | evidence_video | evidence_audio | screen_clip | identity_capture | avatar | export | question_asset | answer_file |
| `bucket` | `VARCHAR(64)` | нет |  |  | Bucket MinIO: evidence | exports | temp | avatars (§21) |
| `object_key` | `VARCHAR(512)` | нет | UK |  | Ключ объекта по схеме §21 `tenant/{tenant}/exam/{exam}/session/{session}/{yyyy}/{mm}/{dd}/{incident}/{media_id}.{ext}`; уникален |
| `content_type` | `VARCHAR(128)` | да |  |  | MIME-тип |
| `codec` | `VARCHAR(64)` | да |  |  | Кодек: h264 предпочтительно, fallback vp8/vp9/opus (§16) |
| `duration_ms` | `INTEGER` | да |  |  | Длительность клипа, мс |
| `size_bytes` | `BIGINT` | да |  |  | Размер, байт |
| `sha256` | `VARCHAR(64)` | да |  |  | SHA-256 содержимого, заявленный клиентом (§16) |
| `sha256_verified` | `BOOL` | нет |  | `False` | Хэш подтверждён сервером после загрузки (status VERIFIED) |
| `started_at` | `DATETIME(6)` | да |  |  | Начало клипа (с pre-roll) |
| `ended_at` | `DATETIME(6)` | да |  |  | Конец клипа (с post-roll) |
| `trigger_at` | `DATETIME(6)` | да |  |  | Момент события-триггера |
| `pre_seconds` | `FLOAT` | да |  |  | Секунд контекста до события (5–10 по §16) |
| `post_seconds` | `FLOAT` | да |  |  | Секунд контекста после события |
| `status` | `VARCHAR(16)` | нет | IX | `PENDING` | PENDING | UPLOADED | VERIFIED | FAILED | DELETED (`states.json.media`) |
| `encrypted_client_side` | `BOOL` | нет |  | `False` | Клип зашифрован на клиенте (encrypted ring buffer) |
| `sse` | `VARCHAR(16)` | да |  |  | Server-side encryption MinIO (AES256) при MINIO_SSE_ENABLED |
| `retention_until` | `DATETIME(6)` | да | IX |  | Дата автоматического удаления по retention rule |
| `legal_hold` | `BOOL` | нет |  | `False` | Юридическое удержание — retention не удаляет (Object Lock/WORM, §21) |
| `uploaded_at` | `DATETIME(6)` | да |  |  | Момент завершения загрузки |
| `deleted_at` | `DATETIME(6)` | да |  |  | Момент удаления по retention / вручную |
| `upload_attempts` | `INTEGER` | нет |  | `0` | Число попыток загрузки (retry с exponential backoff, §16, §23) |
| `meta` | `JSON` | да |  |  | Дополнительные метаданные (JSON) |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `updated_at` | `DATETIME(6)` | нет |  | utcnow() | Время последнего изменения, UTC |

Ограничения и составные индексы:
- UNIQUE `uq_media_files_object_key` (object_key)
- INDEX `ix_media_files_session_kind` (session_id, media_kind)

### proctoring_events

**Назначение:** Нормализованные события прокторинга (клиентские AI/browser/sensor, серверные, ручные). **ТЗ:** §13, §14, §20, §23, §34. **Модель:** `ProctoringEvent` (`app/models/proctoring.py`).

> Минимальные поля по ТЗ §20 + sequence_no/client_event_id для идемпотентности (ТЗ §23).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `organization_id` | `VARCHAR(36)` | нет | FK, IX → `organizations.id (ON DELETE CASCADE)` |  | Организация (tenant); граница изоляции данных (ADR-018) |
| `session_id` | `VARCHAR(36)` | нет | FK → `exam_sessions.id (ON DELETE CASCADE)` |  | Экзаменационная сессия (`exam_sessions.id`) |
| `event_type` | `VARCHAR(48)` | нет |  |  | Тип по каталогу `packages/contracts/events.json` (§34) |
| `source` | `VARCHAR(24)` | нет |  |  | client_ai | client_browser | client_sensor | server | proctor |
| `detector` | `VARCHAR(48)` | да |  |  | Детектор-источник: face_presence, multiple_faces, phone_object, browser_guard, sensor_guard … |
| `started_at` | `DATETIME(6)` | нет |  |  | Начало, UTC |
| `ended_at` | `DATETIME(6)` | да |  |  | Окончание события (NULL = продолжается) |
| `confidence` | `FLOAT` | нет |  | `1.0` | Уверенность детектора/модели, 0..1 |
| `quality_score` | `FLOAT` | нет |  | `1.0` | Качество кадра/сигнала, 0..1 (низкое качество снижает confidence, а не повышает риск — §15) |
| `severity` | `VARCHAR(16)` | нет |  |  | low | medium | high (по каталогу или переопределено клиентом/проктором) |
| `is_technical` | `BOOL` | нет |  | `False` | Техническое событие — не участвует в academic risk (§15) |
| `model_version` | `VARCHAR(64)` | да |  |  | Версия AI-модели, выдавшей результат (§12, §13) |
| `payload_json` | `JSON` | да |  |  | Дополнительные данные детектора (bbox, yaw/pitch/roll, уровень громкости …) |
| `incident_id` | `VARCHAR(36)` | да | FK, IX → `incidents.id (ON DELETE SET NULL)` |  | Инцидент, в который объединено событие (NULL — не сгруппировано) |
| `client_event_id` | `VARCHAR(64)` | нет |  |  | UUID события на клиенте — ключ идемпотентности, уникален в сессии (ADR-009) |
| `sequence_no` | `BIGINT` | нет |  | `0` | Sequence number offline-очереди клиента (§23) |
| `client_received_offset_ms` | `INTEGER` | да |  |  | Обнаруженный сдвиг часов клиента относительно сервера, мс |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время приёма сервером, UTC |
| `created_by` | `VARCHAR(36)` | да |  |  | Проктор — для PROCTOR_MANUAL |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_proctoring_events_session_client_event` (session_id, client_event_id)
- INDEX `ix_proctoring_events_type_started` (event_type, started_at)
- INDEX `ix_proctoring_events_session_started` (session_id, started_at)

### incident_events

**Назначение:** Связь инцидент ↔ события (M:N). **ТЗ:** §15, §20. **Модель:** `IncidentEvent` (`app/models/proctoring.py`).

| Колонка | Тип (MySQL) | Null | Ключ | По умолчанию | Описание |
|---|---|---|---|---|---|
| `incident_id` | `VARCHAR(36)` | нет | FK, IX → `incidents.id (ON DELETE CASCADE)` |  | Инцидент (`incidents.id`) |
| `event_id` | `VARCHAR(36)` | нет | FK, IX → `proctoring_events.id (ON DELETE CASCADE)` |  | Событие (`proctoring_events.id`) |
| `created_at` | `DATETIME(6)` | нет |  | utcnow() | Время создания, UTC |
| `id` | `VARCHAR(36)` | нет | PK | uuid4() | Первичный ключ — UUID v4, CHAR(36) (ADR-009) |

Ограничения и составные индексы:
- UNIQUE `uq_incident_events_incident_event` (incident_id, event_id)
