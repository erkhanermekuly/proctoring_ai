# Модель данных: ER-диаграмма и словарь данных

Документ входит в комплект поставки по ТЗ §32 («ER diagram и data dictionary») и описывает
модель данных так, как она реализована. Источник истины — код:

- ORM-модели: `apps/api/app/models.py`;
- миграции Alembic: `apps/api/migrations/versions/20260820_0001_auth_rbac_audit.py` …
  `20260930_0013_phase_b_foundation.py`;
- тип времени: `apps/api/app/timeutils.py` (`UTCDateTime`).

Требования: ТЗ §20 (модель данных), §21 (MinIO), §22 (безопасность и приватность), §28 (audit —
неизменяемая история событий и review). Связанные решения: [ADR-005](../adr/ADR-005-mysql-minio.md)
(MySQL + MinIO), [ADR-007](../adr/ADR-007-versioned-model-policy.md) (версии модели и политики),
[ADR-012](../adr/ADR-012-mysql-datetime6-read-committed.md) (DATETIME(6) и READ COMMITTED).

## 1. Общие соглашения

| Соглашение | Реализация |
|---|---|
| СУБД | MySQL 8.x (compose: `mysql:8.4`, `--character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci`). Тесты и разработка без MySQL — SQLite (триггеры неизменяемости там не создаются). |
| Первичные ключи | `VARCHAR(36)` c UUID v4 в текстовом виде (`uuid_str()` в `models.py`); таблицы-связки — составные ключи. |
| Время | Все временные колонки — `UTCDateTime`: в MySQL `DATETIME(6)` (микросекунды), в базе хранится naive-UTC, приложение получает aware-UTC; API отдаёт ISO 8601 с суффиксом `Z` (`docs/api/contracts.md`). Без долей секунды MySQL **округлял** время (до +0,5 с), что давало ложные конфликты повторов и терял порядок записей — см. ADR-012. Миграция `0013` переводит все прежние колонки в `DATETIME(6)`. |
| Регистрозависимые ключи | Колонки, по которым ищут точным совпадением, — `VARCHAR(n) COLLATE utf8mb4_bin` (`binary_string()` в `models.py`): `answer_revisions.idempotency_key`, `evidence_artifacts.idempotency_key`, `evidence_artifacts.object_key`, `incident_reviews.idempotency_key`, `integration_sync_jobs.idempotency_key`, `external_entities.external_id`, `identity_checks.object_key`, `groups.external_id`, `media_files.object_key`. Остальные строки сравниваются по серверной `utf8mb4_unicode_ci` (регистронезависимо). |
| Бинарные данные | В MySQL бинарные файлы не хранятся (ТЗ §20, запрет в `master promt.md`). Видео evidence, снимки проверки личности и файлы (`media_files`) лежат в закрытом MinIO; в MySQL — `object_key`, SHA-256, размер, тип и временные метки. |
| Мультиарендность | Почти все прикладные таблицы несут `organization_id` (FK на `organizations.id`). Сервер берёт организацию только из проверенного access-токена и пользователя в БД, а не из запроса (`app/dependencies.py`, `app/authz.py`). |
| JSON | Колонки `JSON` MySQL. Размеры ограничиваются на входе API (`app/schemas.py`: ответ ≤ 64 КБ, payload события ≤ 8 КБ, прочие детали ≤ 16 КБ, конфигурация интеграции ≤ 32 КБ). |
| Неизменяемость | `audit_logs`, `answer_revisions`, `incident_reviews`, `proctoring_events` защищены триггерами MySQL `BEFORE UPDATE` и `BEFORE DELETE` с `SIGNAL SQLSTATE '45000'` (раздел 5). |
| Уровень изоляции | Пул API и worker открывает транзакции в `READ COMMITTED` (`app/db.py`), см. ADR-012. |

### Классы данных (используются в словаре)

| Класс | Значение |
|---|---|
| **P0** | Не персональные данные: справочники, конфигурация, служебные ключи. |
| **P1** | Персональные данные: идентифицирующие сведения (ФИО, e-mail, IP, User-Agent), учебные записи (ответы, баллы). |
| **P2** | Чувствительные персональные данные: результаты наблюдения и прокторинга (события, риск, инциденты, решения, апелляции), видеоэпизоды evidence, сведения о приспособлениях (могут раскрывать состояние здоровья). |
| **B** | Биометрические данные: снимки лица для проверки личности (ТЗ §12, §22). Доступ — только с правом `identity.review`. |
| **S** | Секреты: хеши паролей, зашифрованные TOTP-секреты и секреты интеграций, хеши refresh-токенов и кодов восстановления. |

## 2. Обзорная ER-диаграмма

Все 38 таблиц `models.py` и основные связи. Связи `organization_id → organizations` и
«авторские» ссылки на `users` (`created_by`, `assigned_by`, `reviewed_by` и т. п.) на обзорной
схеме опущены, чтобы она оставалась читаемой; полный список внешних ключей — в разделе 4,
атрибуты и ключи — на диаграммах по доменам (раздел 3).

```mermaid
erDiagram
    organizations ||--o{ users : ""
    organizations ||--o{ roles : ""
    organizations ||--o{ groups : ""
    organizations ||--o{ exams : ""
    users ||--o{ user_roles : ""
    roles ||--o{ user_roles : ""
    roles ||--o{ role_permissions : ""
    permissions ||--o{ role_permissions : ""
    users ||--o{ user_groups : ""
    groups ||--o{ user_groups : ""
    users ||--o{ refresh_tokens : ""
    users |o--o{ audit_logs : "actor"
    question_banks ||--o{ questions : ""
    questions ||--o{ answer_options : ""
    exams ||--o{ exam_sections : ""
    exams ||--o{ exam_questions : ""
    questions ||--o{ exam_questions : ""
    exam_sections ||--o{ exam_questions : ""
    exams ||--o{ exam_staff : ""
    users ||--o{ exam_staff : ""
    proctoring_policies |o--o{ exams : "policy_id"
    exams ||--o{ exam_assignments : ""
    users ||--o{ exam_assignments : "student"
    exam_assignments ||--o{ exam_sessions : ""
    exams ||--o{ exam_sessions : ""
    users ||--o{ exam_sessions : "student"
    exam_sessions ||--o{ student_answers : ""
    exam_sessions ||--o{ answer_revisions : ""
    questions ||--o{ student_answers : ""
    exam_sessions ||--o| session_consents : ""
    exam_sessions ||--o{ system_checks : ""
    exam_sessions ||--o{ identity_checks : ""
    exam_sessions ||--o{ proctoring_events : ""
    exam_sessions ||--o| session_risk : ""
    exam_sessions ||--o{ risk_snapshots : ""
    exam_sessions ||--o{ evidence_artifacts : ""
    exam_sessions ||--o{ proctoring_incidents : ""
    proctoring_incidents ||--o{ incident_events : ""
    proctoring_events ||--o{ incident_events : ""
    proctoring_incidents ||--o{ incident_reviews : ""
    proctoring_incidents ||--o| appeals : ""
    exam_sessions ||--o{ proctor_messages : ""
    questions |o--o{ media_files : "attachment"
    exam_sessions |o--o{ media_files : "answer file"
    integration_connections ||--o{ integration_sync_jobs : ""
    integration_connections ||--o{ external_entities : ""
```

## 3. Диаграммы по доменам (атрибуты и ключи)

Типы на диаграммах логические: `uuid` = `VARCHAR(36)`, `varchar_bin` = `VARCHAR COLLATE
utf8mb4_bin`, `datetime6` = `DATETIME(6)` UTC. Составные уникальные ключи указаны в комментариях
атрибутов; точные типы — в словаре (раздел 6).

### 3.1. Организация, пользователи, доступ, аудит

```mermaid
erDiagram
    organizations ||--o{ users : "organization_id"
    organizations ||--o{ roles : "organization_id"
    organizations ||--o{ groups : "organization_id"
    organizations |o--o{ audit_logs : "organization_id"
    users ||--o{ user_roles : "user_id"
    roles ||--o{ user_roles : "role_id"
    roles ||--o{ role_permissions : "role_id"
    permissions ||--o{ role_permissions : "permission_id"
    users ||--o{ user_groups : "user_id"
    groups ||--o{ user_groups : "group_id"
    users ||--o{ refresh_tokens : "user_id"
    users |o--o{ audit_logs : "actor_id"

    organizations {
        uuid id PK
        varchar name
        varchar slug UK
        bool is_active
        datetime6 created_at
    }
    users {
        uuid id PK
        uuid organization_id FK "UK(organization_id, email)"
        varchar email "UK(organization_id, email)"
        varchar full_name
        varchar password_hash
        varchar status
        int token_version
        bool must_change_password
        datetime6 password_changed_at
        datetime6 last_login_at
        text mfa_secret_encrypted
        datetime6 mfa_enabled_at
        json mfa_recovery_codes
        datetime6 created_at
        datetime6 updated_at
    }
    roles {
        uuid id PK
        uuid organization_id FK "UK(organization_id, code)"
        varchar code "UK(organization_id, code)"
        varchar name
        bool is_system
    }
    permissions {
        uuid id PK
        varchar code UK
        varchar description
    }
    user_roles {
        uuid user_id PK, FK
        uuid role_id PK, FK
        uuid assigned_by "без FK"
        datetime6 assigned_at
    }
    role_permissions {
        uuid role_id PK, FK
        uuid permission_id PK, FK
    }
    groups {
        uuid id PK
        uuid organization_id FK "UK(organization_id, name)"
        varchar name "UK(organization_id, name)"
        varchar code
        varchar_bin external_id
        datetime6 created_at
    }
    user_groups {
        uuid user_id PK, FK
        uuid group_id PK, FK
        datetime6 added_at
    }
    refresh_tokens {
        uuid id PK "= jti refresh-токена"
        uuid user_id FK
        uuid family_id "индекс"
        varchar token_hash UK "SHA-256"
        datetime6 expires_at
        datetime6 created_at
        datetime6 used_at
        datetime6 revoked_at
        uuid replaced_by_id "без FK"
    }
    audit_logs {
        uuid id PK
        uuid organization_id FK
        uuid actor_id FK
        varchar action
        varchar object_type
        uuid object_id "без FK"
        json old_values
        json new_values
        varchar ip_address
        text device_metadata
        varchar correlation_id
        datetime6 created_at
    }
```

### 3.2. Банк вопросов, экзамены, назначения, политики

```mermaid
erDiagram
    organizations ||--o{ question_banks : "organization_id"
    question_banks ||--o{ questions : "bank_id"
    questions ||--o{ answer_options : "question_id"
    organizations ||--o{ exams : "organization_id"
    proctoring_policies |o--o{ exams : "policy_id"
    exams ||--o{ exam_sections : "exam_id"
    exams ||--o{ exam_questions : "exam_id"
    questions ||--o{ exam_questions : "question_id"
    exam_sections ||--o{ exam_questions : "section_id"
    exams ||--o{ exam_staff : "exam_id"
    users ||--o{ exam_staff : "user_id"
    exams ||--o{ exam_assignments : "exam_id"
    users ||--o{ exam_assignments : "student_id"
    organizations ||--o{ proctoring_policies : "organization_id"
    questions |o--o{ media_files : "question_id"

    question_banks {
        uuid id PK
        uuid organization_id FK "UK(organization_id, name)"
        varchar name "UK(organization_id, name)"
        text description
        uuid created_by FK
        datetime6 created_at
    }
    questions {
        uuid id PK
        uuid organization_id FK
        uuid bank_id FK
        varchar question_type
        text prompt
        json content_json
        json correct_answer_json
        decimal points
        varchar difficulty
        json tags_json
        bool is_active
        uuid created_by FK
        datetime6 created_at
        datetime6 updated_at
    }
    answer_options {
        uuid id PK
        uuid question_id FK "UK(question_id, position)"
        text text
        int position "UK(question_id, position)"
    }
    exams {
        uuid id PK
        uuid organization_id FK
        varchar title
        text description
        varchar status
        datetime6 starts_at
        datetime6 ends_at
        int duration_minutes
        int max_attempts
        bool randomize_questions
        bool randomize_options
        varchar consent_version
        bool requires_camera
        bool requires_microphone
        bool requires_screen_share
        bool requires_identity_check
        text allowed_materials
        varchar results_visibility
        uuid policy_id FK
        json proctoring_json
        int questions_per_attempt
        uuid created_by FK
        datetime6 created_at
        datetime6 updated_at
    }
    exam_sections {
        uuid id PK
        uuid exam_id FK "UK(exam_id, position)"
        varchar title
        int position "UK(exam_id, position)"
    }
    exam_questions {
        uuid exam_id PK, FK
        uuid question_id PK, FK
        uuid section_id FK
        int position
        decimal points_override
    }
    exam_staff {
        uuid exam_id PK, FK
        uuid user_id PK, FK
        varchar role "TEACHER | PROCTOR"
        uuid assigned_by FK
        datetime6 assigned_at
    }
    exam_assignments {
        uuid id PK
        uuid organization_id FK
        uuid exam_id FK "UK(exam_id, student_id)"
        uuid student_id FK "UK(exam_id, student_id)"
        uuid assigned_by FK
        datetime6 assigned_at
        int extra_time_minutes
        json accommodations_json
    }
    proctoring_policies {
        uuid id PK
        uuid organization_id FK "UK(organization_id, name, version)"
        varchar name "UK(organization_id, name, version)"
        int version "UK(organization_id, name, version)"
        varchar mode
        varchar risk_profile
        json settings_json
        bool is_active
        uuid created_by FK
        datetime6 created_at
    }
```

### 3.3. Экзаменационная сессия, ответы, проверка личности, файлы

```mermaid
erDiagram
    exam_assignments ||--o{ exam_sessions : "assignment_id"
    exams ||--o{ exam_sessions : "exam_id"
    users ||--o{ exam_sessions : "student_id"
    users |o--o{ exam_sessions : "terminated_by"
    exam_sessions ||--o{ student_answers : "session_id"
    questions ||--o{ student_answers : "question_id"
    exam_sessions ||--o{ answer_revisions : "session_id"
    questions ||--o{ answer_revisions : "question_id"
    exam_sessions ||--o| session_consents : "session_id"
    exam_sessions ||--o{ system_checks : "session_id"
    exam_sessions ||--o{ identity_checks : "session_id"
    users |o--o{ identity_checks : "reviewed_by"
    exam_sessions |o--o{ media_files : "session_id"
    users ||--o{ media_files : "uploaded_by"

    exam_sessions {
        uuid id PK
        uuid organization_id FK
        uuid exam_id FK
        uuid assignment_id FK "UK(assignment_id, attempt_number)"
        uuid student_id FK
        int attempt_number "UK(assignment_id, attempt_number)"
        varchar status
        datetime6 server_deadline
        datetime6 started_at
        datetime6 submitted_at
        decimal score_earned
        decimal score_possible
        varchar grading_status
        json policy_snapshot
        datetime6 last_heartbeat_at
        json selected_question_ids
        json sensor_status_json
        datetime6 sensor_updated_at
        uuid terminated_by FK
        text termination_reason
        datetime6 created_at
    }
    student_answers {
        uuid session_id PK, FK
        uuid question_id PK, FK
        json value_json
        int version
        datetime6 server_timestamp
        bool is_correct
        decimal awarded_points
        bool requires_manual_grading
        datetime6 graded_at
        uuid graded_by FK
        text grader_comment
    }
    answer_revisions {
        uuid id PK
        uuid session_id FK "UK(session_id, idempotency_key); UK(session_id, question_id, version)"
        uuid question_id FK
        int version
        json value_json
        varchar_bin idempotency_key
        datetime6 client_timestamp
        datetime6 server_timestamp
    }
    session_consents {
        uuid id PK
        uuid session_id FK, UK
        uuid user_id FK
        varchar policy_version
        datetime6 accepted_at
    }
    system_checks {
        uuid id PK
        uuid session_id FK
        bool passed
        json results_json
        datetime6 created_at
    }
    identity_checks {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid user_id FK
        varchar method
        varchar status
        varchar_bin object_key UK
        varchar media_type
        varchar sha256
        int size_bytes
        json details_json
        uuid reviewed_by FK
        datetime6 reviewed_at
        datetime6 created_at
        datetime6 expires_at
        datetime6 deleted_at
    }
    media_files {
        uuid id PK
        uuid organization_id FK
        varchar kind
        varchar status
        varchar_bin object_key UK
        varchar media_type
        varchar filename
        int size_bytes
        varchar sha256
        uuid uploaded_by FK
        uuid question_id FK
        uuid session_id FK
        datetime6 created_at
        datetime6 expires_at
        datetime6 deleted_at
    }
```

### 3.4. Прокторинг: события, риск, инциденты, review, апелляции, evidence, сообщения

```mermaid
erDiagram
    exam_sessions ||--o{ proctoring_events : "session_id"
    exam_sessions ||--o| session_risk : "session_id"
    exam_sessions ||--o{ risk_snapshots : "session_id"
    exam_sessions ||--o{ evidence_artifacts : "session_id"
    exam_sessions ||--o{ proctoring_incidents : "session_id"
    users |o--o{ proctoring_incidents : "created_by"
    proctoring_incidents ||--o{ incident_events : "incident_id"
    proctoring_events ||--o{ incident_events : "event_id"
    proctoring_incidents ||--o{ incident_reviews : "incident_id"
    users ||--o{ incident_reviews : "reviewer_id"
    proctoring_incidents ||--o| appeals : "incident_id"
    exam_sessions ||--o{ appeals : "session_id"
    users ||--o{ appeals : "student_id"
    users |o--o{ appeals : "resolved_by"
    exam_sessions ||--o{ proctor_messages : "session_id"
    users ||--o{ proctor_messages : "sender_id"

    proctoring_events {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK "UK(session_id, sequence_number)"
        int sequence_number "UK(session_id, sequence_number)"
        varchar event_type
        varchar source
        datetime6 started_at
        datetime6 ended_at
        decimal confidence
        decimal quality_score
        varchar severity
        varchar model_version
        json payload_json
        datetime6 created_at
    }
    session_risk {
        uuid session_id PK, FK
        uuid organization_id FK
        decimal score
        decimal academic_raw
        varchar profile
        varchar rule_version
        json factors_json
        json technical_json
        datetime6 updated_at
    }
    risk_snapshots {
        uuid id PK
        uuid session_id FK
        decimal score
        decimal academic_raw
        varchar profile
        varchar rule_version
        json factors_json
        datetime6 created_at
    }
    evidence_artifacts {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK "UK(session_id, idempotency_key)"
        varchar_bin idempotency_key "UK(session_id, idempotency_key)"
        varchar_bin object_key UK
        varchar status
        varchar media_type
        varchar codec
        varchar sha256
        int size_bytes
        int duration_ms
        datetime6 started_at
        datetime6 ended_at
        json trigger_event_ids
        datetime6 created_at
        datetime6 uploaded_at
        datetime6 expires_at
        datetime6 deleted_at
    }
    proctoring_incidents {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        varchar status
        varchar severity
        varchar title
        varchar primary_event_type
        varchar kind "AUTO | MANUAL | TECHNICAL"
        uuid created_by FK
        varchar escalated_to
        datetime6 escalated_at
        text escalation_note
        datetime6 started_at
        datetime6 ended_at
        int event_count
        datetime6 created_at
        datetime6 updated_at
    }
    incident_events {
        uuid incident_id PK, FK
        uuid event_id PK, FK
        datetime6 linked_at
    }
    incident_reviews {
        uuid id PK
        uuid organization_id FK
        uuid incident_id FK "UK(incident_id, idempotency_key)"
        uuid reviewer_id FK
        varchar decision
        text rationale
        varchar previous_status
        varchar_bin idempotency_key "UK(incident_id, idempotency_key)"
        datetime6 created_at
    }
    appeals {
        uuid id PK
        uuid organization_id FK
        uuid incident_id FK, UK
        uuid session_id FK
        uuid student_id FK
        text rationale
        varchar status "OPEN | UPHELD | OVERTURNED"
        datetime6 created_at
        uuid resolved_by FK
        datetime6 resolved_at
        text resolution_rationale
    }
    proctor_messages {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid sender_id FK
        text body
        datetime6 created_at
        datetime6 acknowledged_at
    }
```

### 3.5. Интеграции

```mermaid
erDiagram
    organizations ||--o{ integration_connections : "organization_id"
    users ||--o{ integration_connections : "created_by"
    integration_connections ||--o{ integration_sync_jobs : "connection_id"
    integration_connections ||--o{ external_entities : "connection_id"

    integration_connections {
        uuid id PK
        uuid organization_id FK "UK(organization_id, provider, name)"
        varchar provider "UK(organization_id, provider, name)"
        varchar name "UK(organization_id, provider, name)"
        varchar endpoint
        json config_json
        text encrypted_secret
        bool is_active
        uuid created_by FK
        datetime6 created_at
        datetime6 updated_at
    }
    integration_sync_jobs {
        uuid id PK
        uuid organization_id FK
        uuid connection_id FK "UK(connection_id, idempotency_key)"
        varchar direction
        varchar status
        varchar_bin idempotency_key "UK(connection_id, idempotency_key)"
        json counts_json
        varchar error_code
        datetime6 started_at
        datetime6 finished_at
    }
    external_entities {
        uuid id PK
        uuid organization_id FK
        uuid connection_id FK "UK(connection_id, entity_type, external_id)"
        varchar entity_type "UK(connection_id, entity_type, external_id)"
        varchar_bin external_id "UK(connection_id, entity_type, external_id)"
        json payload_json
        varchar checksum
        datetime6 synced_at
    }
```

## 4. Внешние ключи (полный список)

Все внешние ключи — без каскадного удаления (`ON DELETE` по умолчанию, т. е. `RESTRICT`):
удаление родителя при существующих ссылках запрещено СУБД.

| Таблица | Колонка | Ссылается на | NULL |
|---|---|---|---|
| `users` | `organization_id` | `organizations.id` | нет |
| `roles` | `organization_id` | `organizations.id` | нет |
| `user_roles` | `user_id` / `role_id` | `users.id` / `roles.id` | нет |
| `role_permissions` | `role_id` / `permission_id` | `roles.id` / `permissions.id` | нет |
| `groups` | `organization_id` | `organizations.id` | нет |
| `user_groups` | `user_id` / `group_id` | `users.id` / `groups.id` | нет |
| `refresh_tokens` | `user_id` | `users.id` | нет |
| `audit_logs` | `organization_id` | `organizations.id` | да |
| `audit_logs` | `actor_id` | `users.id` | да (системные действия worker) |
| `question_banks` | `organization_id`, `created_by` | `organizations.id`, `users.id` | нет |
| `questions` | `organization_id`, `bank_id`, `created_by` | `organizations.id`, `question_banks.id`, `users.id` | нет |
| `answer_options` | `question_id` | `questions.id` | нет |
| `exams` | `organization_id`, `created_by` | `organizations.id`, `users.id` | нет |
| `exams` | `policy_id` | `proctoring_policies.id` | да |
| `exam_staff` | `exam_id`, `user_id`, `assigned_by` | `exams.id`, `users.id`, `users.id` | нет |
| `exam_questions` | `exam_id`, `question_id`, `section_id` | `exams.id`, `questions.id`, `exam_sections.id` | нет |
| `exam_sections` | `exam_id` | `exams.id` | нет |
| `exam_assignments` | `organization_id`, `exam_id`, `student_id`, `assigned_by` | `organizations.id`, `exams.id`, `users.id`, `users.id` | нет |
| `exam_sessions` | `organization_id`, `exam_id`, `assignment_id`, `student_id` | `organizations.id`, `exams.id`, `exam_assignments.id`, `users.id` | нет |
| `exam_sessions` | `terminated_by` | `users.id` | да |
| `student_answers` | `session_id`, `question_id` | `exam_sessions.id`, `questions.id` | нет |
| `student_answers` | `graded_by` | `users.id` | да |
| `answer_revisions` | `session_id`, `question_id` | `exam_sessions.id`, `questions.id` | нет |
| `session_consents` | `session_id` (UNIQUE), `user_id` | `exam_sessions.id`, `users.id` | нет |
| `system_checks` | `session_id` | `exam_sessions.id` | нет |
| `identity_checks` | `organization_id`, `session_id`, `user_id` | `organizations.id`, `exam_sessions.id`, `users.id` | нет |
| `identity_checks` | `reviewed_by` | `users.id` | да |
| `proctoring_events` | `organization_id`, `session_id` | `organizations.id`, `exam_sessions.id` | нет |
| `session_risk` | `session_id` (PK), `organization_id` | `exam_sessions.id`, `organizations.id` | нет |
| `risk_snapshots` | `session_id` | `exam_sessions.id` | нет |
| `evidence_artifacts` | `organization_id`, `session_id` | `organizations.id`, `exam_sessions.id` | нет |
| `proctoring_incidents` | `organization_id`, `session_id` | `organizations.id`, `exam_sessions.id` | нет |
| `proctoring_incidents` | `created_by` | `users.id` | да (только ручные инциденты) |
| `incident_events` | `incident_id`, `event_id` | `proctoring_incidents.id`, `proctoring_events.id` | нет |
| `incident_reviews` | `organization_id`, `incident_id`, `reviewer_id` | `organizations.id`, `proctoring_incidents.id`, `users.id` | нет |
| `proctoring_policies` | `organization_id`, `created_by` | `organizations.id`, `users.id` | нет |
| `integration_connections` | `organization_id`, `created_by` | `organizations.id`, `users.id` | нет |
| `integration_sync_jobs` | `organization_id`, `connection_id` | `organizations.id`, `integration_connections.id` | нет |
| `external_entities` | `organization_id`, `connection_id` | `organizations.id`, `integration_connections.id` | нет |
| `media_files` | `organization_id`, `uploaded_by` | `organizations.id`, `users.id` | нет |
| `media_files` | `question_id` / `session_id` | `questions.id` / `exam_sessions.id` | да |
| `proctor_messages` | `organization_id`, `session_id`, `sender_id` | `organizations.id`, `exam_sessions.id`, `users.id` | нет |
| `appeals` | `organization_id`, `incident_id` (UNIQUE), `session_id`, `student_id` | `organizations.id`, `proctoring_incidents.id`, `exam_sessions.id`, `users.id` | нет |
| `appeals` | `resolved_by` | `users.id` | да |

Колонки-ссылки **без** внешнего ключа (осознанно): `user_roles.assigned_by`,
`refresh_tokens.family_id`, `refresh_tokens.replaced_by_id`, `audit_logs.object_id`
(полиморфная ссылка: тип объекта — в `object_type`), `evidence_artifacts.trigger_event_ids`
(JSON-массив id событий).

## 5. Неизменяемые таблицы (триггеры MySQL)

| Таблица | Триггеры | Миграция | Что защищается |
|---|---|---|---|
| `audit_logs` | `audit_logs_no_update`, `audit_logs_no_delete` | `20260820_0001_auth_rbac_audit.py` | Журнал аудита (ТЗ §22, §28). |
| `answer_revisions` | `answer_revisions_no_update`, `answer_revisions_no_delete` | `20260820_0002_exam_core.py` | История ответов (ТЗ §11: версия и server timestamp каждого изменения). |
| `incident_reviews` | `incident_reviews_no_update`, `incident_reviews_no_delete` | `20260820_0008_incidents_review.py` | Решения review и решения по апелляциям (ТЗ §9: без изменения исходной записи). |
| `proctoring_events` | `proctoring_events_no_update`, `proctoring_events_no_delete` | `20261001_0014_event_immutability.py` | Исходные события прокторинга (ТЗ §28 «неизменяемая история событий»; ТЗ §9: review не меняет исходную запись). |

Каждый триггер — `BEFORE UPDATE`/`BEFORE DELETE ... FOR EACH ROW SIGNAL SQLSTATE '45000'`.
Следствия, которые нужно учитывать в эксплуатации:

- записи этих таблиц нельзя удалить ни приложением, ни retention-процедурой; архивирование или
  удаление по требованию закона возможно только регламентной процедурой DBA с временным снятием
  триггеров (требует привилегии `TRIGGER`; runtime-учётная запись приложения в compose имеет только
  `SELECT`, `INSERT`, `UPDATE`, `DELETE` — `infra/docker/mysql/initdb.d/10-proctoring-grants.sh`);
- удаление родительских строк (`exam_sessions`, `proctoring_incidents`, `users`, `organizations`)
  при наличии связанных неизменяемых записей невозможно (внешние ключи без каскада);
- на SQLite (тесты, локальная разработка) триггеры не создаются.

## 6. Словарь данных

Обозначения колонок: **NULL** — допускается ли NULL; **Кл.** — класс данных (раздел 1).
Для каждой таблицы указано, какие модули её пишут и какой retention реализован.
Если retention не указан — автоматического удаления нет (строки хранятся бессрочно, срок
определяется регламентом организации; ТЗ §22 «configurable retention» для этих таблиц пока не
реализован — см. раздел 7).

### 6.1. `organizations` — организации (арендаторы)

Пишет: `app/bootstrap.py` (первичная организация). API создания организаций нет (Super Admin/SaaS
не реализован). Кл. P0.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK, UUID. |
| `name` | VARCHAR(255) | нет | Название. |
| `slug` | VARCHAR(100) | нет | Уникальный код организации; вводится при входе (`organization_slug`). |
| `is_active` | BOOL | нет | Вход в неактивную организацию запрещён (`app/auth_api.py`). |
| `created_at` | DATETIME(6) | нет | UTC. |

### 6.2. `users` — учётные записи

Пишут: `app/bootstrap.py`, `app/admin_api.py` (создание), `app/user_import_api.py` (импорт CSV),
модули администрирования пользователей и собственной учётной записи (`app/user_admin_api.py`,
`app/account_api.py`: пароль, MFA, блокировка), `app/accounts.py` (время входа при выдаче сеанса).
Retention: нет.

| Колонка | Тип | NULL | Кл. | Описание |
|---|---|---|---|---|
| `id` | VARCHAR(36) | нет | P1 | PK. |
| `organization_id` | VARCHAR(36) | нет | P0 | FK. `UNIQUE(organization_id, email)`. |
| `email` | VARCHAR(320) | нет | P1 | Логин; приложение приводит к нижнему регистру. |
| `full_name` | VARCHAR(255) | нет | P1 | ФИО. |
| `password_hash` | VARCHAR(512) | нет | S | Хеш пароля `pwdlib` (`PasswordHash.recommended()`, Argon2id), `app/security.py`. |
| `status` | VARCHAR(20) | нет | P0 | `ACTIVE` / `DISABLED`. |
| `token_version` | INT | нет | P0 | Версия токенов: увеличение делает недействительными все выданные access/refresh-токены (смена ролей, пароля, блокировка). |
| `must_change_password` | BOOL | нет | P0 | Требование сменить временный пароль. |
| `password_changed_at` | DATETIME(6) | да | P1 | Последняя смена пароля. |
| `last_login_at` | DATETIME(6) | да | P1 | Последний успешный вход. |
| `mfa_secret_encrypted` | TEXT | да | S | TOTP-секрет, зашифрованный Fernet (`app/integration_secrets.py`, ключ `INTEGRATION_ENCRYPTION_KEY`). |
| `mfa_enabled_at` | DATETIME(6) | да | P1 | Когда включена MFA; NULL — MFA выключена. |
| `mfa_recovery_codes` | JSON | да | S | Массив SHA-256-хешей одноразовых кодов восстановления. |
| `created_at`, `updated_at` | DATETIME(6) | нет | P0 | UTC. |

### 6.3. `roles`, `permissions`, `user_roles`, `role_permissions` — RBAC

Пишут: `app/bootstrap.py` (системные роли и права, идемпотентно), миграции `0009`, `0010`, `0012`,
`0013` (досев прав), `app/admin_api.py` / `app/user_admin_api.py` (роли пользователя). Кл. P0
(связь пользователя с ролью — P1).

| Таблица.колонка | Тип | NULL | Описание |
|---|---|---|---|
| `roles.id` | VARCHAR(36) | нет | PK. |
| `roles.organization_id` | VARCHAR(36) | нет | FK; `UNIQUE(organization_id, code)`. Роли принадлежат организации. |
| `roles.code` | VARCHAR(64) | нет | `STUDENT`, `TEACHER`, `PROCTOR`, `ADMINISTRATOR`, `EXAM_COMMITTEE` (набор прав — `ROLE_PERMISSIONS` в `app/bootstrap.py`). |
| `roles.name` | VARCHAR(100) | нет | Отображаемое имя. |
| `roles.is_system` | BOOL | нет | Системная роль из bootstrap. |
| `permissions.id` | VARCHAR(36) | нет | PK. |
| `permissions.code` | VARCHAR(100) | нет | UNIQUE. Код права (`exams.manage`, `proctoring.review`, `identity.review`, …; полный список — `PERMISSIONS` в `app/bootstrap.py`). Права глобальны, роли — по организациям. |
| `permissions.description` | VARCHAR(255) | нет | Описание. |
| `user_roles.user_id`, `user_roles.role_id` | VARCHAR(36) | нет | Составной PK, FK. |
| `user_roles.assigned_by` | VARCHAR(36) | да | Кто назначил (без FK). |
| `user_roles.assigned_at` | DATETIME(6) | нет | UTC. |
| `role_permissions.role_id`, `role_permissions.permission_id` | VARCHAR(36) | нет | Составной PK, FK. |

### 6.4. `groups`, `user_groups` — учебные группы

Пишут: `app/groups_api.py` (группы и участники), `app/user_import_api.py` (импорт пользователей
из CSV с группами); назначения экзамена по группам читают участников. Кл. P0 (группа), P1
(членство).

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `groups.id` | VARCHAR(36) | нет | PK. |
| `groups.organization_id` | VARCHAR(36) | нет | FK; `UNIQUE(organization_id, name)`. |
| `groups.name` | VARCHAR(255) | нет | Название группы/подразделения. |
| `groups.code` | VARCHAR(64) | да | Код группы. |
| `groups.external_id` | VARCHAR(255) utf8mb4_bin | да | Идентификатор во внешней системе (Platonus/CSV). |
| `groups.created_at` | DATETIME(6) | нет | UTC. |
| `user_groups.user_id`, `user_groups.group_id` | VARCHAR(36) | нет | Составной PK, FK; индекс по `group_id`. |
| `user_groups.added_at` | DATETIME(6) | нет | UTC. |

### 6.5. `refresh_tokens` — семьи refresh-токенов

Пишет: `app/auth_api.py` (login, MFA verify, refresh, logout), `app/accounts.py` (выдача и отзыв
сеансов), смена пароля; удаляет worker (`app/token_retention.py`). Кл. S. Retention: строки,
истёкшие более суток назад, удаляет задача worker'а `refresh_tokens_purged` (пакетами по 1000;
истёкший токен отклоняется ещё при проверке подписи JWT, строка для него не нужна).

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK = `jti` refresh-токена. |
| `user_id` | VARCHAR(36) | нет | FK. |
| `family_id` | VARCHAR(36) | нет | Семья ротации (индекс `ix_refresh_tokens_family`). Повторное использование токена отзывает всю семью. |
| `token_hash` | VARCHAR(64) | нет | SHA-256 токена (UNIQUE). Сам токен не хранится. |
| `expires_at` | DATETIME(6) | нет | Истечение (по умолчанию 7 дней); индекс `ix_refresh_tokens_expires` для очистки. |
| `created_at` | DATETIME(6) | нет | UTC. |
| `used_at` | DATETIME(6) | да | Когда токен обменян на новую пару (условный `UPDATE … WHERE used_at IS NULL`). |
| `revoked_at` | DATETIME(6) | да | Отзыв (logout, reuse detection). |
| `replaced_by_id` | VARCHAR(36) | да | `jti` следующего токена семьи. |

### 6.6. `audit_logs` — журнал аудита (неизменяемый)

Пишут: `app/audit.py` (`add_audit_log`, вызывается всеми модулями, включая worker), `app/bootstrap.py`,
`app/media_api.py` (первый доступ к медиа). Читает: `GET /admin/audit-logs` (`audit.read`).
Кл. P1/P2 (IP, User-Agent, значения до/после могут содержать ПДн). Retention: удаление запрещено
триггером.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id` | VARCHAR(36) | да | FK; NULL — действие вне организации (например, неудачный вход неизвестного пользователя). |
| `actor_id` | VARCHAR(36) | да | FK на пользователя; NULL — системное действие (worker). |
| `action` | VARCHAR(100) | нет | Код действия: `auth.login_succeeded`, `session.submitted`, `incident.reviewed`, `evidence.download_url_issued`, `media.accessed`, `session.auto_submitted`, … |
| `object_type` | VARCHAR(100) | нет | Тип объекта (`exam_session`, `proctoring_incident`, `evidence`, …). |
| `object_id` | VARCHAR(36) | да | Идентификатор объекта (без FK). |
| `old_values`, `new_values` | JSON | да | Значения до/после (ТЗ §22). Секреты и токены сюда не пишутся. |
| `ip_address` | VARCHAR(45) | да | IP клиента (`request.client.host`; uvicorn доверяет `X-Forwarded-For` только из подсети шлюза). |
| `device_metadata` | TEXT | да | User-Agent (≤ 1000 символов). |
| `correlation_id` | VARCHAR(64) | да | `X-Correlation-Id` запроса (`app/middleware.py`). |
| `created_at` | DATETIME(6) | нет | UTC; индекс `(organization_id, created_at)`. |

### 6.7. `question_banks`, `questions`, `answer_options` — банк вопросов

Пишут: `app/question_bank_api.py` (банки), `app/question_api.py`, `app/question_attachments_api.py`, `app/question_transfer_api.py`
(импорт). Доступ — автор банка и надзорные роли (`app/authz.py`). Кл. P0 (содержимое экзамена —
конфиденциально до экзамена). Retention: нет; вопрос удаляется мягко (`is_active = false`).

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `question_banks.id` | VARCHAR(36) | нет | PK. |
| `question_banks.organization_id` | VARCHAR(36) | нет | FK; `UNIQUE(organization_id, created_by, name)`: название уникально у автора (миграция `0034`). |
| `question_banks.name` | VARCHAR(255) | нет | Название. |
| `question_banks.description` | TEXT | да | Описание. |
| `question_banks.created_by` | VARCHAR(36) | нет | FK — автор (определяет область доступа). |
| `question_banks.created_at` | DATETIME(6) | нет | UTC. |
| `questions.id` | VARCHAR(36) | нет | PK. |
| `questions.organization_id` | VARCHAR(36) | нет | FK. |
| `questions.bank_id` | VARCHAR(36) | нет | FK; индекс `(bank_id, question_type)`. |
| `questions.question_type` | VARCHAR(40) | нет | `SINGLE_CHOICE`, `MULTIPLE_CHOICE`, `TRUE_FALSE`, `SHORT_TEXT`, `ESSAY`, `NUMERIC`, `MATCHING`, `ORDERING`, `FILL_IN_THE_BLANK`, `IMAGE_FILE` (ТЗ §11). |
| `questions.prompt` | TEXT | нет | Формулировка. |
| `questions.content_json` | JSON | да | Параметры типа (`targets`, `tolerance`, `case_sensitive`, …). |
| `questions.correct_answer_json` | JSON | да | Правильный ответ в каноническом формате (`docs/api/contracts.md`); студенту не отдаётся. |
| `questions.points` | DECIMAL(8,2) | нет | Баллы. |
| `questions.difficulty` | VARCHAR(32) | да | Сложность. |
| `questions.tags_json` | JSON | да | Теги. |
| `questions.is_active` | BOOL | нет | Мягкое удаление. |
| `questions.created_by` | VARCHAR(36) | нет | FK. |
| `questions.created_at` / `updated_at` | DATETIME(6) | нет / да | UTC. |
| `answer_options.id` | VARCHAR(36) | нет | PK; студент отвечает id вариантов. |
| `answer_options.question_id` | VARCHAR(36) | нет | FK; `UNIQUE(question_id, position)`. |
| `answer_options.text` | TEXT | нет | Текст варианта. |
| `answer_options.position` | INT | нет | Позиция; в ней хранится правильный ответ. |

### 6.8. `exams`, `exam_sections`, `exam_questions` — экзамены

Пишет: `app/exam_api.py` (создание, изменение DRAFT, публикация, архивирование). Кл. P0.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `exams.id` | VARCHAR(36) | нет | PK. |
| `exams.organization_id` | VARCHAR(36) | нет | FK. |
| `exams.title`, `exams.description` | VARCHAR(255), TEXT | нет, да | Название, описание. |
| `exams.status` | VARCHAR(20) | нет | `DRAFT` → `PUBLISHED` → `ARCHIVED`. |
| `exams.starts_at`, `exams.ends_at` | DATETIME(6) | нет | Окно экзамена (UTC). |
| `exams.duration_minutes` | INT | нет | Длительность попытки. |
| `exams.max_attempts` | INT | нет | Число попыток. |
| `exams.randomize_questions`, `exams.randomize_options` | BOOL | нет | Серверное детерминированное перемешивание (HMAC `SHUFFLE_KEY`). |
| `exams.consent_version` | VARCHAR(64) | нет | Версия политики обработки данных, которую студент принимает (`session_consents.policy_version`). |
| `exams.requires_camera`, `requires_microphone`, `requires_screen_share`, `requires_identity_check` | BOOL | нет | Требования к устройствам и проверке личности. |
| `exams.allowed_materials` | TEXT | да | Разрешённые материалы (показываются студенту). |
| `exams.results_visibility` | VARCHAR(20) | нет | `HIDDEN` / `AFTER_GRADING` / `IMMEDIATE`. |
| `exams.policy_id` | VARCHAR(36) | да | FK на версию политики; NULL — активная политика организации на момент создания сессии. |
| `exams.proctoring_json` | JSON | да | Собственные правила прокторинга экзамена (`session_rules.ExamProctoringRules`: `mode`, `risk_profile`, `detectors`, `require_fullscreen`, `allow_copy_paste`, `offline_action`, `offline_terminate_minutes`, `risk_weights`), заданные на шаге «Правила прокторинга»; NULL — действует политика. Срок хранения записей всегда берётся из политики. |
| `exams.questions_per_attempt` | INT | да | Случайная выборка вопросов на попытку; NULL — все. |
| `exams.created_by` | VARCHAR(36) | нет | FK — владелец (область доступа, ADR-009). |
| `exams.created_at`, `exams.updated_at` | DATETIME(6) | нет | UTC. |
| `exam_sections.id`, `exam_id`, `title`, `position` | — | нет | Разделы; `UNIQUE(exam_id, position)`. |
| `exam_questions.exam_id`, `question_id` | VARCHAR(36) | нет | Составной PK, FK. |
| `exam_questions.section_id` | VARCHAR(36) | нет | FK. |
| `exam_questions.position` | INT | нет | Авторский порядок. |
| `exam_questions.points_override` | DECIMAL(8,2) | да | Баллы вопроса в этом экзамене (0 — допустимое значение). |

### 6.9. `exam_staff` — сотрудники экзамена (область доступа)

Пишет: `app/exam_staff_api.py` (`POST/DELETE /exams/{id}/staff`). Используется `app/authz.py` (ADR-009).
Кл. P1.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `exam_id`, `user_id` | VARCHAR(36) | нет | Составной PK, FK; индекс по `user_id`. |
| `role` | VARCHAR(16) | нет | `TEACHER` (может управлять экзаменом) или `PROCTOR` (только наблюдение). |
| `assigned_by` | VARCHAR(36) | нет | FK. |
| `assigned_at` | DATETIME(6) | нет | UTC. |

### 6.10. `exam_assignments` — назначения студентам

Пишет: модуль назначений (`app/exam_assignments_api.py`, правила — `app/exam_assignment_service.py`), выбор студентов/групп. Кл. P1; колонка
`accommodations_json` — P2.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id` | VARCHAR(36) | нет | FK. |
| `exam_id`, `student_id` | VARCHAR(36) | нет | FK; `UNIQUE(exam_id, student_id)`. |
| `assigned_by` | VARCHAR(36) | нет | FK. |
| `assigned_at` | DATETIME(6) | нет | UTC. |
| `extra_time_minutes` | INT | нет | Дополнительное время 0–600 мин (ТЗ §27). |
| `accommodations_json` | JSON | да | `{"disabled_detectors": ["face"|"objects"|"audio"|"head_pose"], "note": "…"}` (схема `Accommodations` в `app/session_rules.py`). `note` может содержать сведения о здоровье — P2. |

### 6.11. `exam_sessions` — попытки (экзаменационные сессии)

Пишут: `app/session_api.py` (создание, submit), `app/session_lifecycle_api.py` (system check, старт), `app/identity_api.py`
(`IDENTITY_CHECK → READY`), `app/session_runtime_api.py` (heartbeat, датчики), возобновление
`TEMP_OFFLINE → IN_PROGRESS` с продлением дедлайна при политике PAUSE — `resume_after_offline()` в
`app/session_rules.py` (из heartbeat, autosave, загрузки файла ответа, приёма событий и submit),
`app/proctor_control_api.py` (завершение проктором), `app/session_reopen_api.py` (административное
возобновление `COMPLETED`/`TERMINATED → IN_PROGRESS`), `app/maintenance.py` (worker:
`TEMP_OFFLINE`, автосдача, offline-политика), `app/grading.py` / `app/grading_api.py` (баллы).
Жизненный цикл — [state-machines.md](state-machines.md). Кл. P1 (баллы — учебные записи), P2
(`sensor_status_json`, `termination_reason`).

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id`, `exam_id`, `assignment_id`, `student_id` | VARCHAR(36) | нет | FK; `UNIQUE(assignment_id, attempt_number)`. |
| `attempt_number` | INT | нет | Номер попытки. |
| `status` | VARCHAR(24) | нет | `CREATED`, `SYSTEM_CHECK`, `IDENTITY_CHECK`, `READY`, `IN_PROGRESS`, `TEMP_OFFLINE`, `SUBMITTING`, `COMPLETED`, `TERMINATED` (ТЗ §35). |
| `server_deadline` | DATETIME(6) | да | Серверный дедлайн, задаётся при старте; источник истины для таймера. При `offline_action = PAUSE` сдвигается на время без связи при возобновлении (не дальше `exams.ends_at + extra`). |
| `started_at`, `submitted_at` | DATETIME(6) | да | Серверные метки старта и сдачи (при автосдаче `submitted_at = server_deadline`). При административном возобновлении (`POST /sessions/{id}/reopen`) `submitted_at`, баллы, `grading_status`, `terminated_by` и `termination_reason` очищаются, прежние значения сохраняются в аудите `session.reopened`. |
| `score_earned`, `score_possible` | DECIMAL(10,2) | да | Баллы; студенту фильтруются по `results_visibility`. |
| `grading_status` | VARCHAR(24) | да | `PENDING_MANUAL` / `GRADED`. |
| `policy_snapshot` | JSON | да | Снимок политики на момент создания сессии (ADR-007): `policy_id`, `policy_name`, `policy_version`, `rules_source` (`EXAM` — правила экзамена, `POLICY`, `DEFAULT`), `mode`, `risk_profile`, `risk_rule_version`, итоговые `detectors`, `require_fullscreen`, `allow_copy_paste`, `offline_action`, `offline_terminate_minutes`, `retention_days`, `extra_time_minutes`, `results_visibility`, `score_after_review`, `consent_version`, требования к устройствам, полные `settings`. Строится `build_policy_snapshot()` (`app/session_rules.py`). |
| `last_heartbeat_at` | DATETIME(6) | да | Последний heartbeat; worker переводит в `TEMP_OFFLINE` после 45 с тишины. |
| `selected_question_ids` | JSON | да | Случайная выборка вопросов попытки; NULL — все вопросы. |
| `sensor_status_json` | JSON | да | Последнее состояние устройств из heartbeat: `camera`, `microphone`, `screen`, `ai`, `ai_engine`, `fps`, `fullscreen`, `visible`. |
| `sensor_updated_at` | DATETIME(6) | да | Время снимка датчиков. |
| `terminated_by` | VARCHAR(36) | да | FK — кто завершил (проктор); NULL — система. В отчёте по сессии выводится как `terminated_by_name`. |
| `termination_reason` | TEXT | да | Причина завершения: текст проктора или системный код `OFFLINE_POLICY` / `WINDOW_CLOSED`. Выводится в отчёте по сессии и в CSV-выгрузке экзамена (`app/reports_api.py`). |
| `created_at` | DATETIME(6) | нет | UTC. |

Индексы: `(student_id, status)`, `(organization_id, status, server_deadline)`, `(status,
server_deadline)` и `(status, last_heartbeat_at)` — для выборок worker'а.

### 6.12. `student_answers` — текущие ответы

Пишут: `app/session_answers_api.py` (автосохранение, файлы ответов), `app/grading.py` (автопроверка
при сдаче), `app/grading_api.py` (ручное оценивание). Кл. P1.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `session_id`, `question_id` | VARCHAR(36) | нет | Составной PK, FK. |
| `value_json` | JSON | нет | Ответ в каноническом формате (≤ 64 КБ). |
| `version` | INT | нет | Версия ответа; автосохранение требует `expected_version` (оптимистическая блокировка). |
| `server_timestamp` | DATETIME(6) | нет | Серверное время последнего изменения. |
| `is_correct` | BOOL | да | Результат автопроверки/оценки. |
| `awarded_points` | DECIMAL(8,2) | да | Начисленные баллы. |
| `requires_manual_grading` | BOOL | нет | Нужна ручная проверка (открытые типы). |
| `graded_at`, `graded_by` | DATETIME(6), VARCHAR(36) | да | Ручное оценивание (FK на проверяющего). |
| `grader_comment` | TEXT | да | Комментарий проверяющего. |

### 6.13. `answer_revisions` — история ответов (неизменяемая)

Пишет: `app/session_answers_api.py` (каждое принятое автосохранение). Кл. P1. Retention: удаление
запрещено триггером.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `session_id`, `question_id` | VARCHAR(36) | нет | FK. |
| `version` | INT | нет | Версия; `UNIQUE(session_id, question_id, version)`. |
| `value_json` | JSON | нет | Значение этой версии. |
| `idempotency_key` | VARCHAR(64) utf8mb4_bin | нет | `UNIQUE(session_id, idempotency_key)`: повтор с тем же ключом и значением возвращает сохранённую ревизию, с другим значением — 409. |
| `client_timestamp` | DATETIME(6) | да | Время изменения по часам клиента (справочно). |
| `server_timestamp` | DATETIME(6) | нет | Серверное время — источник истины; индекс `(session_id, server_timestamp)`. |

### 6.14. `session_consents`, `system_checks` — согласие и проверка оборудования

Пишет: `app/session_lifecycle_api.py` (`POST /sessions/{id}/consent`, `POST /sessions/{id}/system-check`). Кл. P1.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `session_consents.id` | VARCHAR(36) | нет | PK. |
| `session_consents.session_id` | VARCHAR(36) | нет | FK, UNIQUE (одно согласие на сессию; NOT NULL с миграции `0012`). |
| `session_consents.user_id` | VARCHAR(36) | нет | FK. |
| `session_consents.policy_version` | VARCHAR(64) | нет | Принятая версия политики обработки данных (= `consent_version` экзамена в снимке). |
| `session_consents.accepted_at` | DATETIME(6) | нет | UTC. |
| `system_checks.id` | VARCHAR(36) | нет | PK. |
| `system_checks.session_id` | VARCHAR(36) | нет | FK (попыток проверки может быть несколько). |
| `system_checks.passed` | BOOL | нет | Итог серверной оценки результатов с учётом требований экзамена. |
| `system_checks.results_json` | JSON | нет | Результаты клиента: `camera`, `microphone`, `screen_share`, `browser_supported`, `network_ok`, `performance_ok`, `details` (≤ 16 КБ). |
| `system_checks.created_at` | DATETIME(6) | нет | UTC. |

### 6.15. `identity_checks` — снимки проверки личности

Пишут: `app/identity_api.py` (снимок, решение проверяющего), `app/evidence_retention.py` (удаление
объекта по сроку). Читают только обладатели `identity.review` (преподаватель этого права не имеет —
биометрия отделена от результатов, ADR-009). Кл. **B** (объект в MinIO), P2 (метаданные и решение).
Retention: `expires_at = created_at + IDENTITY_CHECK_RETENTION_DAYS` (по умолчанию 30 дней); worker
удаляет объект и ставит `deleted_at`, строка (решение) сохраняется; удержание — только пока в
сессии есть инцидент `APPEALED` (срок продлевается на сутки и перепроверяется); незавершённые
загрузки (`PENDING` старше 1 ч) удаляются.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id`, `session_id`, `user_id` | VARCHAR(36) | нет | FK. |
| `method` | VARCHAR(32) | нет | Способ (`PHOTO`). |
| `status` | VARCHAR(20) | нет | `IdentityCheckStatus`: `PENDING` (строка записана до загрузки объекта; в списке снимков и мониторе не показывается) → `CAPTURED` → `VERIFIED` / `REJECTED` (решение человека, один раз). Статус последнего снимка сессии выводится в отчёте по сессии и CSV-выгрузке (`identity_status`, включая `PENDING` — незавершённая загрузка). |
| `object_key` | VARCHAR(512) utf8mb4_bin | нет | UNIQUE; ключ объекта в закрытом bucket. |
| `media_type` | VARCHAR(100) | нет | `image/jpeg` / `image/png`. |
| `sha256` | VARCHAR(64) | нет | SHA-256 содержимого (проверяется при загрузке). |
| `size_bytes` | INT | нет | Размер (≤ 2 МБ по умолчанию). |
| `details_json` | JSON | да | Метаданные захвата (`user_agent`, ≤ 300 символов), результаты локальных проверок клиента из заголовка `X-Identity-Details` (`liveness`, `quality`, `faces`, `confidence`, `model_version`) и решение проверяющего (`review: {decision, rationale}`). |
| `reviewed_by`, `reviewed_at` | VARCHAR(36), DATETIME(6) | да | Кто и когда принял решение. |
| `created_at` | DATETIME(6) | нет | UTC. |
| `expires_at` | DATETIME(6) | нет | Срок хранения снимка. |
| `deleted_at` | DATETIME(6) | да | Когда объект удалён по retention. |

Индексы: `(status, expires_at)`, `(deleted_at, expires_at)`.

### 6.16. `proctoring_events` — нормализованные события прокторинга

Пишут: `app/proctoring_api.py` (приём пакетов из outbox клиента), `app/incident_api.py` (ручной
инцидент проктора: событие `PROCTOR_MANUAL` с отрицательным серверным номером). Строки только
добавляются: `UPDATE`/`DELETE` запрещены триггерами MySQL (миграция `0014`). Кл. P2.
Retention: нет (см. раздел 7).

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id`, `session_id` | VARCHAR(36) | нет | FK; индексы `(session_id, started_at)`, `(organization_id, created_at)`. |
| `sequence_number` | INT | нет | Монотонный номер клиента в сессии; `UNIQUE(session_id, sequence_number)` — идемпотентность повторной доставки (ТЗ §23). События, созданные сервером, получают отрицательные номера (`app/event_catalog.py`). |
| `event_type` | VARCHAR(64) | нет | Тип из каталога ТЗ §34 (`app/event_catalog.py`). |
| `source` | VARCHAR(32) | нет | `browser` / `sensor` / `client_ai` / `proctor`. |
| `started_at`, `ended_at` | DATETIME(6) | нет / да | Интервал события по часам клиента, допустимое окно `[session.started_at − 5 мин, server_time + 120 с]`. |
| `confidence`, `quality_score` | DECIMAL(5,4) | да | Уверенность детектора и качество сигнала (0–1). |
| `severity` | VARCHAR(20) | нет | `low` / `medium` / `high` / `technical` — **вычисляет сервер** по `event_type`, клиентское значение игнорируется. |
| `model_version` | VARCHAR(100) | да | Версия модели/детектора (`mediapipe-blazeface-short-range-f16@b4578f35`, `vad-rms-v1`, …), ADR-007. |
| `payload_json` | JSON | нет | Детали события (≤ 8 КБ): `duration_ms`, `label`, `rms`, `display_surface`, … |
| `created_at` | DATETIME(6) | нет | Серверное время приёма. |

Отличие от минимального набора полей ТЗ §20: вместо колонки `incident_id` связь события с
инцидентом хранится в `incident_events` (событие может быть связано с инцидентом без изменения
самой строки события); добавлены `organization_id` и `sequence_number`.

### 6.17. `session_risk`, `risk_snapshots` — серверный риск

Пишет: `app/proctoring_api.py` после каждого принятого пакета событий (Risk Engine
`app/risk_engine.py`). Читают только проверяющие (`proctoring.review`); студенту риск не показывается.
Кл. P2.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `session_risk.session_id` | VARCHAR(36) | нет | PK, FK — текущая оценка сессии. |
| `session_risk.organization_id` | VARCHAR(36) | нет | FK. |
| `score` | DECIMAL(5,4) | нет | Сглаженный академический риск 0–1. |
| `academic_raw` | DECIMAL(5,4) | нет | Несглаженная оценка окна. |
| `profile` | VARCHAR(20) | нет | `LOW` / `BALANCED` / `STRICT` / `CUSTOM` (из снимка политики). |
| `rule_version` | VARCHAR(100) | нет | Версия правил (`risk-rules-v2`). |
| `factors_json` | JSON | нет | Вклады факторов: `event_type` или `combination`, `strength`, `contribution`, `window_contribution` (сумма вкладов = score). |
| `session_risk.technical_json` | JSON | нет | Технические события окна (в риск не входят). |
| `session_risk.updated_at` | DATETIME(6) | нет | UTC. |
| `risk_snapshots.id` | VARCHAR(36) | нет | PK; история оценок (`score`, `academic_raw`, `profile`, `rule_version`, `factors_json`, `created_at`); индекс `ix_risk_snapshots_session_created` (`session_id`, `created_at`) — последний снимок сессии при ограничении частоты. |

### 6.18. `evidence_artifacts` — эпизоды evidence

Пишут: модуль evidence (`app/evidence_api.py`: регистрация и потоковая загрузка; правила — `app/evidence_rules.py`), `app/evidence_retention.py`
(удаление). Кл. P2 (видео с лицом и окружением студента). Retention: `expires_at` при регистрации
= `retention_days` из снимка политики сессии (по умолчанию `EVIDENCE_RETENTION_DAYS`, 30 дней);
worker удаляет объект MinIO и ставит `status = DELETED`, `deleted_at`. Legal hold: при инцидентах
`CONFIRMED`/`APPEALED` в сессии — бессрочно, после решения `UPHELD` — ещё `retention_days` от даты
решения; решения `OVERTURNED`/`REJECTED` удержание снимают. Регистрации без загрузки (`PENDING`
старше 24 ч) удаляются.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id`, `session_id` | VARCHAR(36) | нет | FK; индекс `(organization_id, session_id)`. |
| `idempotency_key` | VARCHAR(64) utf8mb4_bin | нет | Id задания очереди клиента; `UNIQUE(session_id, idempotency_key)`. |
| `object_key` | VARCHAR(512) utf8mb4_bin | нет | UNIQUE; ключ объекта в закрытом bucket. |
| `status` | VARCHAR(20) | нет | `PENDING` (зарегистрирован) → `AVAILABLE` (содержимое загружено и проверено) → `DELETED`. |
| `media_type` | VARCHAR(100) | нет | `video/webm`, `video/mp4`, `audio/webm`, `audio/mp4`. |
| `codec` | VARCHAR(50) | нет | `H264` / `VP9` / `VP8` / `unknown` (по MIME MediaRecorder). |
| `sha256` | VARCHAR(64) | нет | SHA-256 клипа, проверяется при загрузке. |
| `size_bytes` | INT | нет | Размер (≤ `EVIDENCE_MAX_BYTES`, по умолчанию 50 МБ). |
| `duration_ms` | INT | нет | Длительность (≤ 60 с). |
| `started_at`, `ended_at` | DATETIME(6) | нет | Интервал клипа (по часам клиента). |
| `trigger_event_ids` | JSON | нет | Серверные id событий-триггеров (клиент может передать sequence number, сервер заменяет их на id). |
| `created_at`, `uploaded_at` | DATETIME(6) | нет / да | Регистрация и загрузка. |
| `expires_at` | DATETIME(6) | нет | Срок хранения; индекс `(status, expires_at)`. |
| `deleted_at` | DATETIME(6) | да | Удаление по retention. |

### 6.19. `proctoring_incidents`, `incident_events` — инциденты

Пишут: `app/incidents.py` (группировка событий при приёме), модуль инцидентов (`app/incident_api.py`:
review, эскалация, ручной инцидент), `app/appeals_api.py` и `app/appeals_service.py` (`APPEALED`, `RESOLVED`). Кл. P2.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id`, `session_id` | VARCHAR(36) | нет | FK; индексы `(organization_id, status)`, `(session_id, started_at)`, `(organization_id, status, updated_at)`. |
| `status` | VARCHAR(24) | нет | `NEW`, `AUTO_GROUPED`, `NEEDS_REVIEW`, `CONFIRMED`, `REJECTED`, `INCONCLUSIVE`, `APPEALED`, `RESOLVED` (ТЗ §35). |
| `severity` | VARCHAR(20) | нет | Максимальная серьёзность событий инцидента. |
| `title` | VARCHAR(255) | нет | Англоязычный запасной заголовок; UI локализует по `primary_event_type`. |
| `primary_event_type` | VARCHAR(64) | да | Тип самого серьёзного события (`PROCTOR_MANUAL` для ручных). |
| `kind` | VARCHAR(16) | нет | `AUTO` — сгруппирован из событий; `MANUAL` — создан проктором; `TECHNICAL` — технические события (камера, микрофон, сеть), не подтверждаются как нарушение. |
| `created_by` | VARCHAR(36) | да | FK — проктор для ручного инцидента. |
| `escalated_to`, `escalated_at`, `escalation_note` | VARCHAR(20), DATETIME(6), TEXT | да | Эскалация преподавателю (`TEACHER`) или комиссии (`COMMITTEE`). |
| `started_at`, `ended_at` | DATETIME(6) | нет | Интервал инцидента (объединение событий с зазором ≤ 15 с). |
| `event_count` | INT | нет | Число связанных событий. |
| `created_at`, `updated_at` | DATETIME(6) | нет | UTC. |
| `incident_events.incident_id`, `event_id` | VARCHAR(36) | нет | Составной PK, FK — связь «инцидент ↔ исходные события» без изменения событий. |
| `incident_events.linked_at` | DATETIME(6) | нет | UTC. |

### 6.20. `incident_reviews` — решения review и апелляций (неизменяемые)

Пишут: `app/incident_api.py` (решение проверяющего), `app/appeals_service.py` (решение по апелляции).
Кл. P2. Retention: удаление запрещено триггером.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id`, `incident_id`, `reviewer_id` | VARCHAR(36) | нет | FK. |
| `decision` | VARCHAR(24) | нет | `CONFIRMED` / `REJECTED` / `INCONCLUSIVE` (review) или `UPHELD` / `OVERTURNED` (апелляция). |
| `rationale` | TEXT | нет | Обоснование (обязательно). |
| `previous_status` | VARCHAR(24) | нет | Статус инцидента до решения. |
| `idempotency_key` | VARCHAR(64) utf8mb4_bin | нет | `UNIQUE(incident_id, idempotency_key)`. |
| `created_at` | DATETIME(6) | нет | UTC. |

### 6.21. `appeals` — апелляции студентов

Пишут: `app/appeals_api.py` (подача), `app/appeals_service.py` (решение). Одна апелляция на инцидент (`UNIQUE(incident_id)`). Кл. P2.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id`, `incident_id`, `session_id`, `student_id` | VARCHAR(36) | нет | FK; индексы `(organization_id, status)`, `session_id`, `student_id`. |
| `rationale` | TEXT | нет | Текст апелляции студента. |
| `status` | VARCHAR(20) | нет | `OPEN` → `UPHELD` (решение по инциденту оставлено) / `OVERTURNED` (отменено). |
| `created_at` | DATETIME(6) | нет | UTC. |
| `resolved_by`, `resolved_at`, `resolution_rationale` | VARCHAR(36), DATETIME(6), TEXT | да | Решение комиссии. |

### 6.22. `proctor_messages` — сообщения проктора студенту

Пишет: `app/proctor_control_api.py` (отправка — `proctoring.control`; подтверждение прочтения —
студент). Кл. P2.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id`, `session_id`, `sender_id` | VARCHAR(36) | нет | FK. |
| `body` | TEXT | нет | Текст (≤ 1000 символов, нейтральная формулировка — ТЗ §27). |
| `created_at` | DATETIME(6) | нет | UTC. |
| `acknowledged_at` | DATETIME(6) | да | Когда студент подтвердил прочтение. |

### 6.23. `proctoring_policies` — версии политик прокторинга

Пишет: `app/policies_api.py` (создание версии, активация; `policies.manage`). Кл. P0.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id` | VARCHAR(36) | нет | FK; индекс `(organization_id, is_active)`. |
| `name`, `version` | VARCHAR(255), INT | нет | `UNIQUE(organization_id, name, version)`; версия = max + 1, строки не изменяются. |
| `mode` | VARCHAR(24) | нет | `MANUAL` / `HYBRID` (по умолчанию) / `FULL_AI` / `RECORDED_REVIEW` (ТЗ §5). |
| `risk_profile` | VARCHAR(24) | нет | `LOW` / `BALANCED` / `STRICT` / `CUSTOM`. |
| `settings_json` | JSON | нет | `PolicySettings` (`app/session_rules.py`): `detectors`, `require_fullscreen`, `allow_copy_paste`, `offline_action` (`CONTINUE`/`PAUSE`/`TERMINATE`), `offline_terminate_minutes`, `retention_days`, `risk_weights` (веса академических сигналов 0–1 для профиля `CUSTOM`, ключи — сигналы `risk_engine.WEIGHTS`). |
| `is_active` | BOOL | нет | Активная версия организации (одна). |
| `created_by`, `created_at` | VARCHAR(36), DATETIME(6) | нет | Автор и дата версии. |

### 6.24. `integration_connections`, `integration_sync_jobs`, `external_entities` — интеграции

Пишет: `app/integrations_api.py` (`integrations.manage`). См. [ADR-008](../adr/ADR-008-adapter-layer.md).
Кл.: `encrypted_secret` — S; `external_entities.payload_json` — P1 (данные студентов из внешней
системы); остальное — P0.

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `integration_connections.id` | VARCHAR(36) | нет | PK. |
| `organization_id` | VARCHAR(36) | нет | FK; `UNIQUE(organization_id, provider, name)`. |
| `provider` | VARCHAR(32) | нет | `PLATONUS`, `MOODLE`, `LDAP`, `OIDC`, `SAML2`. |
| `name` | VARCHAR(255) | нет | Имя подключения. |
| `endpoint` | VARCHAR(1000) | нет | Адрес (`https://`, для LDAP — `ldaps://`), проверяется на SSRF при сохранении. |
| `config_json` | JSON | нет | Параметры (≤ 32 КБ); ключи с `secret`/`password`/`token`/`key`/`credential` маскируются в ответах API. |
| `encrypted_secret` | TEXT | да | Секрет, зашифрованный Fernet (`INTEGRATION_ENCRYPTION_KEY`, ротация через MultiFernet). |
| `is_active` | BOOL | нет | Активно ли подключение. |
| `created_by`, `created_at`, `updated_at` | — | нет | Автор и время. |
| `integration_sync_jobs.id` | VARCHAR(36) | нет | PK. |
| `integration_sync_jobs.connection_id` | VARCHAR(36) | нет | FK; `UNIQUE(connection_id, idempotency_key)`. |
| `direction` | VARCHAR(16) | нет | `IMPORT`. |
| `status` | VARCHAR(20) | нет | `RUNNING` / `COMPLETED` / `FAILED`; индекс `(status, started_at)`. |
| `idempotency_key` | VARCHAR(64) utf8mb4_bin | нет | Повтор синхронизации с тем же ключом возвращает прежнее задание. |
| `counts_json` | JSON | нет | `{created, updated, unchanged}`. |
| `error_code` | VARCHAR(100) | да | Код ошибки. |
| `started_at`, `finished_at` | DATETIME(6) | нет / да | UTC. |
| `external_entities.id` | VARCHAR(36) | нет | PK. |
| `external_entities.connection_id` | VARCHAR(36) | нет | FK; `UNIQUE(connection_id, entity_type, external_id)`. |
| `entity_type` | VARCHAR(32) | нет | `STUDENT`, `GROUP`, `COURSE`, `EXAM`, `RESULT`. |
| `external_id` | VARCHAR(255) utf8mb4_bin | нет | Идентификатор во внешней системе. |
| `payload_json` | JSON | нет | Данные сущности (≤ 16 КБ) — staging, в доменные таблицы автоматически не переносится. |
| `checksum` | VARCHAR(64) | нет | SHA-256 канонического JSON: неизменённые сущности не перезаписываются. |
| `synced_at` | DATETIME(6) | нет | UTC. |

### 6.25. `media_files` — файлы вне evidence

Пишут: `app/question_attachments_api.py` (вложения вопросов), `app/session_answers_api.py` (файлы
ответов `IMAGE_FILE`). Выдача — только через `/api/v1/media/<token>` ([ADR-011](../adr/ADR-011-same-origin-media-delivery.md)).
Кл.: вложения вопросов — P0 (конфиденциально до экзамена), файлы ответов — P1. Retention:
автоматического удаления нет (`expires_at` не заполняется); вложение удаляет автор вопроса
(`DELETE /questions/{id}/attachments/{attachment_id}`: строка → `DELETED`, объект удаляется из
хранилища).

| Колонка | Тип | NULL | Описание |
|---|---|---|---|
| `id` | VARCHAR(36) | нет | PK. |
| `organization_id` | VARCHAR(36) | нет | FK; индекс `(organization_id, kind)`. |
| `kind` | VARCHAR(32) | нет | `QUESTION_ATTACHMENT` / `ANSWER_FILE`. |
| `status` | VARCHAR(20) | нет | `AVAILABLE` / `DELETED`. |
| `object_key` | VARCHAR(512) utf8mb4_bin | нет | UNIQUE; ключ объекта в закрытом bucket. |
| `media_type` | VARCHAR(100) | нет | Проверенный тип (сигнатура файла). |
| `filename` | VARCHAR(255) | нет | Исходное имя файла. |
| `size_bytes` | INT | нет | Размер (вложение ≤ 5 МБ, файл ответа ≤ 10 МБ по умолчанию). |
| `sha256` | VARCHAR(64) | нет | SHA-256 содержимого. |
| `uploaded_by` | VARCHAR(36) | нет | FK. |
| `question_id` | VARCHAR(36) | да | FK — вопрос (для вложений и файлов ответа). |
| `session_id` | VARCHAR(36) | да | FK — сессия (для файлов ответа). |
| `created_at` | DATETIME(6) | нет | UTC. |
| `expires_at`, `deleted_at` | DATETIME(6) | да | Срок хранения и удаление. |

## 7. Retention и жизненный цикл данных (сводка)

| Данные | Где | Срок | Механизм |
|---|---|---|---|
| Видео evidence | MinIO + `evidence_artifacts` | `retention_days` политики сессии (по умолчанию 30 дней, `EVIDENCE_RETENTION_DAYS`) | worker `app/maintenance.py` → `purge_expired_evidence`, `purge_stale_pending_evidence` (`app/evidence_retention.py`): удаляет объект, строка → `DELETED`. Legal hold: инцидент `CONFIRMED`/`APPEALED` — бессрочно; `UPHELD` — ещё `retention_days` после решения. |
| Снимки проверки личности (биометрия) | MinIO + `identity_checks` | 30 дней (`IDENTITY_CHECK_RETENTION_DAYS`) | worker → `purge_expired_identity_checks`, `purge_stale_pending_identity`: удаляет объект, `deleted_at`; решение остаётся. Удержание — только на время апелляции (`APPEALED`). |
| Ответы, ревизии, баллы | `student_answers`, `answer_revisions`, `exam_sessions` | бессрочно | Ревизии неизменяемы (триггер). |
| События, риск, инциденты, решения, апелляции | `proctoring_events`, `session_risk`, `risk_snapshots`, `proctoring_incidents`, `incident_events`, `incident_reviews`, `appeals` | бессрочно | `proctoring_events` и `incident_reviews` неизменяемы (триггеры). Автоматического удаления нет. |
| Вложения вопросов и файлы ответов | MinIO + `media_files` | бессрочно | Автоматического удаления нет; вложение удаляет автор вопроса. |
| Аудит | `audit_logs` | бессрочно | Неизменяем (триггер). |
| Refresh-токены | `refresh_tokens` | до `expires_at` + 1 сутки | worker → `refresh_tokens_purged` (`app/token_retention.py`), пакетами по 1000. |
| Счётчики лимитов, denylist, отметки доступа к медиа | Redis `ratelimit:*`, `denylist:access:*`, `media:accessed:*` | TTL: окно лимита; остаток жизни access-токена; 24 ч | `EXPIRE` в Redis. |
| Очереди браузера | IndexedDB `proctoring-exam`, `proctoring-events`, `proctoring-evidence` | до подтверждения сервером | Ответы удаляются после подтверждения, события — после `last_confirmed_sequence`, задания evidence — после загрузки (или при неустранимой ошибке 4xx); после завершения попытки локальные ответы удаляются, данные прокторинга сессии — после выгрузки очередей. Кольцевой буфер видео — только в памяти (30 с), очищается при остановке. |

## 8. Ограничения и расхождения с ТЗ §20–§21 (не реализовано)

- **Таблицы ТЗ §20, которых нет:** `departments` (роль подразделения выполняет `groups`), `courses`
  (сущность `COURSE` есть только в staging `external_entities`), `ai_models`, `ai_model_versions`,
  `ai_profiles` (версии моделей — в коде `apps/web/src/proctoring/aiModels.ts` и в
  `proctoring_events.model_version`; профили риска — `proctoring_policies.risk_profile` и
  `PROFILES` в `app/risk_engine.py`), `system_settings` (настройки — переменные окружения,
  `app/config.py`), `notifications` (есть только `proctor_messages` в рамках сессии; e-mail/SMS не
  реализованы).
- **`proctoring_events.incident_id`** из минимального набора полей ТЗ заменён таблицей `incident_events`.
- **Retention** настроен только для evidence, снимков личности и истёкших refresh-токенов; для
  событий, риск-оценок, ответов, сообщений и аудита автоматических сроков нет, как и процедуры
  удаления по запросу субъекта данных.
- **MinIO (ТЗ §21):** используется один закрытый bucket (`MINIO_EVIDENCE_BUCKET`, по умолчанию
  `proctoring-evidence`) для evidence, снимков личности и файлов; раздельные bucket'ы `evidence`,
  `exports`, `temp`, `avatars`, Object Lock/WORM не реализованы. Шифрование на стороне сервера
  (SSE-S3) включено по умолчанию (встроенный KMS MinIO, `MINIO_KMS_SECRET_KEY`; шифрование bucket'а
  `MINIO_BUCKET_SSE=on` в `infra/docker/minio/minio-init.sh`), но KMS одноключевой, без онлайн-ротации;
  lifecycle-правила MinIO не настраиваются (удаление по сроку выполняет worker).
- **Ключи объектов** следуют схеме ТЗ §21 с суффиксом по виду объекта:
  evidence — `tenant/{org}/exam/{exam}/session/{session}/{yyyy}/{mm}/{dd}/{incident_id | no-incident}/{id}.{webm|mp4}`
  (`evidence_object_key()` в `app/evidence_rules.py`); снимок личности — `…/{yyyy}/{mm}/{dd}/identity/{check_id}.{jpg|png}`
  (`app/identity_api.py`); файл ответа — `…/{yyyy}/{mm}/{dd}/answers/{question_id}/{file_id}.{ext}`
  (`app/session_answers_api.py`); вложение вопроса — `tenant/{org}/question/{question_id}/{yyyy}/{mm}/{dd}/{media_id}.{ext}`
  (`app/question_attachments_api.py`). Объекты, загруженные до фазы B, могут иметь прежний формат
  ключа (`{org}/{session}/{id}`, `identity/{org}/{session}/{id}.jpg`).
