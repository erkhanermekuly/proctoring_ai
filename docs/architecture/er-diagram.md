# ER-диаграмма (ТЗ §20, §32)

> Сгенерировано `docs/architecture/tools/gen_data_dictionary.py` по SQLAlchemy-моделям `apps/api/app/models/*.py` (2026-09-09). Не редактировать вручную — перегенерировать.

Всего таблиц: **43**. Полное описание колонок — в [data-dictionary.md](data-dictionary.md). Идентификаторы — UUID `CHAR(36)` (ADR-009), timestamps — `DATETIME(6)` UTC. Бинарные evidence хранятся в MinIO, в MySQL — только метаданные и хэши (ADR-005).

## Общая схема (ключи и связи)

Показаны только PK/FK/UK-атрибуты; кардинальность: `||` — обязательная ссылка, `|o` — nullable FK, `o|` — уникальная (1:1).

```mermaid
erDiagram
    ai_models {
        uuid id PK
        string code UK
    }
    audit_logs {
        bigint seq PK
    }
    organizations {
        uuid id PK
        string slug UK
    }
    permissions {
        uuid id PK
        string code UK
    }
    roles {
        uuid id PK
        string code UK
    }
    ai_model_versions {
        uuid id PK
        uuid model_id FK
    }
    ai_profiles {
        uuid id PK
        uuid organization_id FK
    }
    departments {
        uuid id PK
        uuid organization_id FK
        uuid parent_id FK
    }
    integration_connections {
        uuid id PK
        uuid organization_id FK
    }
    localization_strings {
        uuid id PK
        uuid organization_id FK
    }
    retention_rules {
        uuid id PK
        uuid organization_id FK
    }
    role_permissions {
        uuid id PK
        uuid role_id FK
        uuid permission_id FK
    }
    system_settings {
        uuid id PK
        uuid organization_id FK
    }
    groups {
        uuid id PK
        uuid organization_id FK
        uuid department_id FK
    }
    proctoring_policies {
        uuid id PK
        uuid organization_id FK
        uuid ai_profile_id FK
    }
    sync_jobs {
        uuid id PK
        uuid organization_id FK
        uuid connection_id FK
        string idempotency_key UK
    }
    users {
        uuid id PK
        uuid organization_id FK
        uuid department_id FK
    }
    courses {
        uuid id PK
        uuid organization_id FK
        uuid department_id FK
        uuid owner_id FK
    }
    group_members {
        uuid id PK
        uuid group_id FK
        uuid user_id FK
    }
    notifications {
        uuid id PK
        uuid organization_id FK
        uuid user_id FK
    }
    refresh_tokens {
        uuid id PK
        uuid user_id FK
        string token_hash UK
    }
    user_roles {
        uuid id PK
        uuid user_id FK
        uuid role_id FK
    }
    exams {
        uuid id PK
        uuid organization_id FK
        uuid course_id FK
        uuid owner_id FK
        uuid policy_id FK
        uuid ai_profile_id FK
    }
    question_banks {
        uuid id PK
        uuid organization_id FK
        uuid course_id FK
        uuid owner_id FK
    }
    exam_assignments {
        uuid id PK
        uuid organization_id FK
        uuid exam_id FK
        uuid user_id FK
        uuid group_id FK
    }
    exam_sections {
        uuid id PK
        uuid exam_id FK
        uuid bank_id FK
    }
    questions {
        uuid id PK
        uuid organization_id FK
        uuid bank_id FK
    }
    answer_options {
        uuid id PK
        uuid question_id FK
    }
    exam_section_questions {
        uuid id PK
        uuid section_id FK
        uuid question_id FK
    }
    exam_sessions {
        uuid id PK
        uuid organization_id FK
        uuid exam_id FK
        uuid user_id FK
        uuid assignment_id FK
    }
    consent_records {
        uuid id PK
        uuid organization_id FK
        uuid user_id FK
        uuid session_id FK
    }
    identity_checks {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid user_id FK
    }
    incidents {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid exam_id FK
    }
    risk_snapshots {
        uuid id PK
        uuid session_id FK
    }
    session_messages {
        uuid id PK
        uuid session_id FK
    }
    session_risk {
        uuid id PK
        uuid session_id FK UK
    }
    student_answers {
        uuid id PK
        uuid session_id FK
        uuid question_id FK
    }
    answer_revisions {
        uuid id PK
        uuid answer_id FK
    }
    appeals {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid incident_id FK
        uuid student_id FK
    }
    incident_reviews {
        uuid id PK
        uuid incident_id FK
        uuid reviewer_id FK
    }
    media_files {
        uuid id PK
        uuid organization_id FK
        uuid exam_id FK
        uuid session_id FK
        uuid incident_id FK
        string object_key UK
    }
    proctoring_events {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid incident_id FK
    }
    incident_events {
        uuid id PK
        uuid incident_id FK
        uuid event_id FK
    }
    ai_models ||--o{ ai_model_versions : "model_id"
    organizations |o--o{ ai_profiles : "organization_id"
    organizations ||--o{ departments : "organization_id"
    departments |o--o{ departments : "parent_id"
    organizations ||--o{ integration_connections : "organization_id"
    organizations |o--o{ localization_strings : "organization_id"
    organizations |o--o{ retention_rules : "organization_id"
    roles ||--o{ role_permissions : "role_id"
    permissions ||--o{ role_permissions : "permission_id"
    organizations |o--o{ system_settings : "organization_id"
    organizations ||--o{ groups : "organization_id"
    departments |o--o{ groups : "department_id"
    organizations |o--o{ proctoring_policies : "organization_id"
    ai_profiles |o--o{ proctoring_policies : "ai_profile_id"
    organizations ||--o{ sync_jobs : "organization_id"
    integration_connections ||--o{ sync_jobs : "connection_id"
    organizations ||--o{ users : "organization_id"
    departments |o--o{ users : "department_id"
    organizations ||--o{ courses : "organization_id"
    departments |o--o{ courses : "department_id"
    users ||--o{ courses : "owner_id"
    groups ||--o{ group_members : "group_id"
    users ||--o{ group_members : "user_id"
    organizations ||--o{ notifications : "organization_id"
    users |o--o{ notifications : "user_id"
    users ||--o{ refresh_tokens : "user_id"
    users ||--o{ user_roles : "user_id"
    roles ||--o{ user_roles : "role_id"
    organizations ||--o{ exams : "organization_id"
    courses |o--o{ exams : "course_id"
    users ||--o{ exams : "owner_id"
    proctoring_policies |o--o{ exams : "policy_id"
    ai_profiles |o--o{ exams : "ai_profile_id"
    organizations ||--o{ question_banks : "organization_id"
    courses |o--o{ question_banks : "course_id"
    users ||--o{ question_banks : "owner_id"
    organizations ||--o{ exam_assignments : "organization_id"
    exams ||--o{ exam_assignments : "exam_id"
    users |o--o{ exam_assignments : "user_id"
    groups |o--o{ exam_assignments : "group_id"
    exams ||--o{ exam_sections : "exam_id"
    question_banks |o--o{ exam_sections : "bank_id"
    organizations ||--o{ questions : "organization_id"
    question_banks ||--o{ questions : "bank_id"
    questions ||--o{ answer_options : "question_id"
    exam_sections ||--o{ exam_section_questions : "section_id"
    questions ||--o{ exam_section_questions : "question_id"
    organizations ||--o{ exam_sessions : "organization_id"
    exams ||--o{ exam_sessions : "exam_id"
    users ||--o{ exam_sessions : "user_id"
    exam_assignments |o--o{ exam_sessions : "assignment_id"
    organizations ||--o{ consent_records : "organization_id"
    users ||--o{ consent_records : "user_id"
    exam_sessions |o--o{ consent_records : "session_id"
    organizations ||--o{ identity_checks : "organization_id"
    exam_sessions ||--o{ identity_checks : "session_id"
    users ||--o{ identity_checks : "user_id"
    organizations ||--o{ incidents : "organization_id"
    exam_sessions ||--o{ incidents : "session_id"
    exams ||--o{ incidents : "exam_id"
    exam_sessions ||--o{ risk_snapshots : "session_id"
    exam_sessions ||--o{ session_messages : "session_id"
    exam_sessions ||--o| session_risk : "session_id"
    exam_sessions ||--o{ student_answers : "session_id"
    questions ||--o{ student_answers : "question_id"
    student_answers ||--o{ answer_revisions : "answer_id"
    organizations ||--o{ appeals : "organization_id"
    exam_sessions ||--o{ appeals : "session_id"
    incidents |o--o{ appeals : "incident_id"
    users ||--o{ appeals : "student_id"
    incidents ||--o{ incident_reviews : "incident_id"
    users ||--o{ incident_reviews : "reviewer_id"
    organizations ||--o{ media_files : "organization_id"
    exams |o--o{ media_files : "exam_id"
    exam_sessions |o--o{ media_files : "session_id"
    incidents |o--o{ media_files : "incident_id"
    organizations ||--o{ proctoring_events : "organization_id"
    exam_sessions ||--o{ proctoring_events : "session_id"
    incidents |o--o{ proctoring_events : "incident_id"
    incidents ||--o{ incident_events : "incident_id"
    proctoring_events ||--o{ incident_events : "event_id"
```

## Домен «Организации, пользователи, роли» (`app/models/auth.py`)

Таблицы: `organizations`, `permissions`, `roles`, `departments`, `role_permissions`, `groups`, `users`, `group_members`, `refresh_tokens`, `user_roles`.

```mermaid
erDiagram
    organizations {
        uuid id PK
        string name
        string slug UK
        string locale_default
        string timezone
        bool is_active
        json branding
        json limits
        json settings
        datetime created_at
        datetime updated_at
    }
    permissions {
        uuid id PK
        string code UK
        text description
    }
    roles {
        uuid id PK
        string code UK
        string name
        text description
        bool is_system
    }
    departments {
        uuid id PK
        uuid organization_id FK
        uuid parent_id FK
        string name
        string code
        string external_id
        datetime created_at
        datetime updated_at
    }
    role_permissions {
        uuid id PK
        uuid role_id FK
        uuid permission_id FK
    }
    groups {
        uuid id PK
        uuid organization_id FK
        uuid department_id FK
        string name
        string code
        string external_id
        string source
        datetime created_at
        datetime updated_at
    }
    users {
        uuid id PK
        uuid organization_id FK
        uuid department_id FK
        string email
        string username
        string full_name
        string password_hash
        string auth_provider
        string external_id
        string student_id
        string locale
        bool is_active
        bool mfa_enabled
        string mfa_secret
        json mfa_recovery_hashes
        uuid reference_photo_media_id
        datetime biometric_consent_at
        json accommodations
        int failed_logins
        datetime locked_until
        datetime last_login_at
        datetime password_changed_at
        json attributes
        datetime created_at
        datetime updated_at
    }
    group_members {
        uuid id PK
        uuid group_id FK
        uuid user_id FK
        datetime joined_at
    }
    refresh_tokens {
        uuid id PK
        uuid user_id FK
        uuid family_id
        string token_hash UK
        datetime expires_at
        datetime revoked_at
        uuid replaced_by_id
        string ip
        string user_agent
        bool mfa_passed
        datetime created_at
    }
    user_roles {
        uuid id PK
        uuid user_id FK
        uuid role_id FK
        uuid granted_by
        datetime granted_at
    }
    organizations ||--o{ departments : "organization_id"
    departments |o--o{ departments : "parent_id"
    roles ||--o{ role_permissions : "role_id"
    permissions ||--o{ role_permissions : "permission_id"
    organizations ||--o{ groups : "organization_id"
    departments |o--o{ groups : "department_id"
    organizations ||--o{ users : "organization_id"
    departments |o--o{ users : "department_id"
    groups ||--o{ group_members : "group_id"
    users ||--o{ group_members : "user_id"
    users ||--o{ refresh_tokens : "user_id"
    users ||--o{ user_roles : "user_id"
    roles ||--o{ user_roles : "role_id"
```

## Домен «Курсы, вопросы, экзамены, сессии, ответы, идентификация» (`app/models/exam.py`)

Таблицы: `courses`, `exams`, `question_banks`, `exam_assignments`, `exam_sections`, `questions`, `answer_options`, `exam_section_questions`, `exam_sessions`, `identity_checks`, `student_answers`, `answer_revisions`.

```mermaid
erDiagram
    courses {
        uuid id PK
        uuid organization_id FK
        uuid department_id FK
        uuid owner_id FK
        string code
        string title
        text description
        string external_id
        bool is_archived
        datetime created_at
        datetime updated_at
    }
    exams {
        uuid id PK
        uuid organization_id FK
        uuid course_id FK
        uuid owner_id FK
        uuid policy_id FK
        uuid ai_profile_id FK
        string title
        text description
        text instructions
        text rules_text
        string status
        datetime window_start
        datetime window_end
        int duration_minutes
        int max_attempts
        bool shuffle_questions
        bool shuffle_options
        float pass_score_percent
        string proctoring_mode
        json detectors
        json allowed_materials
        json allowed_urls
        string results_visibility
        bool appeals_enabled
        int appeal_window_hours
        string offline_policy
        int offline_grace_seconds
        bool require_identity
        bool require_screen_share
        bool require_fullscreen
        bool require_camera
        bool require_mic
        bool block_copy_paste
        string lockdown_level
        string external_id
        int version
        datetime published_at
        datetime created_at
        datetime updated_at
    }
    question_banks {
        uuid id PK
        uuid organization_id FK
        uuid course_id FK
        uuid owner_id FK
        string title
        text description
        json categories
        bool is_archived
        datetime created_at
        datetime updated_at
    }
    exam_assignments {
        uuid id PK
        uuid organization_id FK
        uuid exam_id FK
        uuid user_id FK
        uuid group_id FK
        uuid assigned_by
        datetime window_start
        datetime window_end
        int max_attempts
        int extra_time_minutes
        json accommodations
        json proctor_ids
        bool is_active
        datetime created_at
        datetime updated_at
    }
    exam_sections {
        uuid id PK
        uuid exam_id FK
        uuid bank_id FK
        string title
        int order_index
        int random_count
        bool shuffle_questions
        float points_override
    }
    questions {
        uuid id PK
        uuid organization_id FK
        uuid bank_id FK
        string question_type
        text text
        text explanation
        string category
        json tags
        int difficulty
        float default_points
        json config
        uuid media_file_id
        string media_url
        int version
        bool is_active
        uuid created_by
        json stats
        datetime created_at
        datetime updated_at
    }
    answer_options {
        uuid id PK
        uuid question_id FK
        text text
        bool is_correct
        int order_index
        string match_key
        json payload
    }
    exam_section_questions {
        uuid id PK
        uuid section_id FK
        uuid question_id FK
        int order_index
        float points
    }
    exam_sessions {
        uuid id PK
        uuid organization_id FK
        uuid exam_id FK
        uuid user_id FK
        uuid assignment_id FK
        int attempt_no
        string status
        string proctoring_mode
        datetime started_at
        datetime deadline_at
        datetime submitted_at
        datetime completed_at
        datetime terminated_at
        uuid terminated_by
        string termination_reason
        json question_order
        json option_orders
        json policy_snapshot
        json ai_profile_snapshot
        json model_versions
        string policy_version
        string ai_profile_version
        string consent_version
        datetime consent_accepted_at
        json system_check
        string identity_status
        json sensor_status
        datetime last_heartbeat_at
        int last_event_seq
        datetime offline_since
        int offline_seconds_total
        int reconnect_count
        json client_info
        string ip
        string user_agent
        float score
        float max_score
        string grading_status
        float risk_score
        string risk_level
        float technical_score
        int extra_time_minutes
        datetime results_released_at
        datetime created_at
        datetime updated_at
    }
    identity_checks {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid user_id FK
        string check_type
        string result
        float confidence
        float quality_score
        float threshold
        string model_version
        json challenge
        uuid reference_media_id
        uuid capture_media_id
        string reason
        datetime created_at
    }
    student_answers {
        uuid id PK
        uuid session_id FK
        uuid question_id FK
        json answer
        int version
        bool is_final
        float auto_score
        float manual_score
        float max_points
        string grading_status
        uuid graded_by
        datetime graded_at
        text grader_comment
        datetime last_client_timestamp
        datetime created_at
        datetime updated_at
    }
    answer_revisions {
        uuid id PK
        uuid answer_id FK
        int version
        string idempotency_key
        datetime client_timestamp
        datetime server_timestamp
        string source
        uuid actor_id
        text reason
    }
    ai_profiles {
        uuid id PK
    }
    departments {
        uuid id PK
    }
    groups {
        uuid id PK
    }
    organizations {
        uuid id PK
    }
    proctoring_policies {
        uuid id PK
    }
    users {
        uuid id PK
    }
    organizations ||--o{ courses : "organization_id"
    departments |o--o{ courses : "department_id"
    users ||--o{ courses : "owner_id"
    organizations ||--o{ exams : "organization_id"
    courses |o--o{ exams : "course_id"
    users ||--o{ exams : "owner_id"
    proctoring_policies |o--o{ exams : "policy_id"
    ai_profiles |o--o{ exams : "ai_profile_id"
    organizations ||--o{ question_banks : "organization_id"
    courses |o--o{ question_banks : "course_id"
    users ||--o{ question_banks : "owner_id"
    organizations ||--o{ exam_assignments : "organization_id"
    exams ||--o{ exam_assignments : "exam_id"
    users |o--o{ exam_assignments : "user_id"
    groups |o--o{ exam_assignments : "group_id"
    exams ||--o{ exam_sections : "exam_id"
    question_banks |o--o{ exam_sections : "bank_id"
    organizations ||--o{ questions : "organization_id"
    question_banks ||--o{ questions : "bank_id"
    questions ||--o{ answer_options : "question_id"
    exam_sections ||--o{ exam_section_questions : "section_id"
    questions ||--o{ exam_section_questions : "question_id"
    organizations ||--o{ exam_sessions : "organization_id"
    exams ||--o{ exam_sessions : "exam_id"
    users ||--o{ exam_sessions : "user_id"
    exam_assignments |o--o{ exam_sessions : "assignment_id"
    organizations ||--o{ identity_checks : "organization_id"
    exam_sessions ||--o{ identity_checks : "session_id"
    users ||--o{ identity_checks : "user_id"
    exam_sessions ||--o{ student_answers : "session_id"
    questions ||--o{ student_answers : "question_id"
    student_answers ||--o{ answer_revisions : "answer_id"
```

## Домен «События, инциденты, review, evidence, риск, апелляции» (`app/models/proctoring.py`)

Таблицы: `incidents`, `risk_snapshots`, `session_messages`, `session_risk`, `appeals`, `incident_reviews`, `media_files`, `proctoring_events`, `incident_events`.

```mermaid
erDiagram
    incidents {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid exam_id FK
        string incident_type
        string family
        string status
        string severity
        string base_severity
        bool is_technical
        bool escalated
        datetime started_at
        datetime ended_at
        text summary
        json factors
        float risk_contribution
        float max_confidence
        float mean_quality
        uuid created_by
        string source
        string escalated_to
        uuid escalated_by
        datetime escalated_at
        string last_decision
        datetime last_reviewed_at
        bool evidence_expected
        string group_key
        datetime created_at
        datetime updated_at
    }
    risk_snapshots {
        uuid id PK
        uuid session_id FK
        datetime at
        float score
        float raw_score
        string level
        float technical_score
        json contributions
        json interactions
        string profile_version
        string rule_version
        string source
    }
    session_messages {
        uuid id PK
        uuid session_id FK
        uuid sender_id
        string sender_role
        string kind
        text text
        string locale
        datetime created_at
        datetime delivered_at
        datetime read_at
    }
    session_risk {
        uuid id PK
        uuid session_id FK UK
        float score
        float peak_score
        string level
        float academic_score
        float technical_score
        json top_factors
        json incident_counts
        int confirmed_incidents
        int rejected_incidents
        string profile_version
        string rule_version
        datetime updated_at
    }
    appeals {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid incident_id FK
        uuid student_id FK
        text reason
        string status
        text decision_comment
        uuid decided_by
        datetime decided_at
        json attachments
        datetime created_at
        datetime updated_at
    }
    incident_reviews {
        uuid id PK
        uuid incident_id FK
        uuid reviewer_id FK
        string reviewer_role
        string decision
        string previous_status
        string new_status
        text comment
        string severity_override
        datetime created_at
    }
    media_files {
        uuid id PK
        uuid organization_id FK
        uuid exam_id FK
        uuid session_id FK
        uuid incident_id FK
        uuid owner_id
        string media_kind
        string bucket
        string object_key UK
        string content_type
        string codec
        int duration_ms
        bigint size_bytes
        string sha256
        bool sha256_verified
        datetime started_at
        datetime ended_at
        datetime trigger_at
        float pre_seconds
        float post_seconds
        string status
        bool encrypted_client_side
        string sse
        datetime retention_until
        bool legal_hold
        datetime uploaded_at
        datetime deleted_at
        int upload_attempts
        json meta
        datetime created_at
        datetime updated_at
    }
    proctoring_events {
        uuid id PK
        uuid organization_id FK
        uuid session_id FK
        uuid incident_id FK
        string event_type
        string source
        string detector
        datetime started_at
        datetime ended_at
        float confidence
        float quality_score
        string severity
        bool is_technical
        string model_version
        json payload_json
        string client_event_id
        bigint sequence_no
        int client_received_offset_ms
        datetime created_at
        uuid created_by
    }
    incident_events {
        uuid id PK
        uuid incident_id FK
        uuid event_id FK
        datetime created_at
    }
    exam_sessions {
        uuid id PK
    }
    exams {
        uuid id PK
    }
    organizations {
        uuid id PK
    }
    users {
        uuid id PK
    }
    organizations ||--o{ incidents : "organization_id"
    exam_sessions ||--o{ incidents : "session_id"
    exams ||--o{ incidents : "exam_id"
    exam_sessions ||--o{ risk_snapshots : "session_id"
    exam_sessions ||--o{ session_messages : "session_id"
    exam_sessions ||--o| session_risk : "session_id"
    organizations ||--o{ appeals : "organization_id"
    exam_sessions ||--o{ appeals : "session_id"
    incidents |o--o{ appeals : "incident_id"
    users ||--o{ appeals : "student_id"
    incidents ||--o{ incident_reviews : "incident_id"
    users ||--o{ incident_reviews : "reviewer_id"
    organizations ||--o{ media_files : "organization_id"
    exams |o--o{ media_files : "exam_id"
    exam_sessions |o--o{ media_files : "session_id"
    incidents |o--o{ media_files : "incident_id"
    organizations ||--o{ proctoring_events : "organization_id"
    exam_sessions ||--o{ proctoring_events : "session_id"
    incidents |o--o{ proctoring_events : "incident_id"
    incidents ||--o{ incident_events : "incident_id"
    proctoring_events ||--o{ incident_events : "event_id"
```

## Домен «AI-модели/профили, политики, интеграции, аудит, уведомления» (`app/models/admin.py`)

Таблицы: `ai_models`, `audit_logs`, `ai_model_versions`, `ai_profiles`, `integration_connections`, `localization_strings`, `retention_rules`, `system_settings`, `proctoring_policies`, `sync_jobs`, `notifications`, `consent_records`.

```mermaid
erDiagram
    ai_models {
        uuid id PK
        string code UK
        string name
        string task
        string vendor
        string runtime
        text description
        text limitations
        datetime created_at
        datetime updated_at
    }
    audit_logs {
        bigint seq PK
        uuid organization_id
        uuid actor_id
        string actor_role
        string action
        string object_type
        string object_id
        json old_values
        json new_values
        json details
        string ip
        string user_agent
        json device
        string correlation_id
        datetime created_at
        string prev_hash
        string entry_hash
    }
    ai_model_versions {
        uuid id PK
        uuid model_id FK
        string version
        string artifact_url
        string sha256
        bigint size_bytes
        json metrics
        json thresholds
        json supported_backends
        bool is_active
        datetime released_at
        text notes
        datetime created_at
        datetime updated_at
    }
    ai_profiles {
        uuid id PK
        uuid organization_id FK
        string name
        string kind
        string version
        string rule_version
        json config
        json disabled_signals
        bool is_active
        bool is_default
        uuid created_by
        text change_note
        datetime created_at
        datetime updated_at
    }
    integration_connections {
        uuid id PK
        uuid organization_id FK
        string provider
        string name
        json config
        string secret_ref
        bool is_enabled
        string status
        text status_message
        datetime last_sync_at
        string schedule_cron
        uuid created_by
        datetime created_at
        datetime updated_at
    }
    localization_strings {
        uuid id PK
        uuid organization_id FK
        string locale
        string key
        text value
        uuid updated_by
        datetime updated_at
    }
    retention_rules {
        uuid id PK
        uuid organization_id FK
        string target
        int days
        bool keep_confirmed_incidents
        int legal_hold_days
        uuid updated_by
        float min_quality
        datetime created_at
        datetime updated_at
    }
    system_settings {
        uuid id PK
        uuid organization_id FK
        string key
        json value
        bool is_secret
        uuid updated_by
        datetime updated_at
    }
    proctoring_policies {
        uuid id PK
        uuid organization_id FK
        uuid ai_profile_id FK
        string name
        string version
        bool is_template
        bool is_default
        string mode
        json detectors
        json thresholds
        json identity
        json evidence
        json offline
        json browser
        json privacy
        json inference
        uuid created_by
        bool is_active
        datetime created_at
        datetime updated_at
    }
    sync_jobs {
        uuid id PK
        uuid organization_id FK
        uuid connection_id FK
        string job_type
        string status
        string celery_task_id
        string idempotency_key UK
        uuid requested_by
        datetime started_at
        datetime finished_at
        json stats
        text error
        datetime created_at
    }
    notifications {
        uuid id PK
        uuid organization_id FK
        uuid user_id FK
        string channel
        string template
        string subject
        text body
        string recipient
        string status
        json payload
        text error
        int attempts
        datetime sent_at
        datetime read_at
        datetime created_at
    }
    consent_records {
        uuid id PK
        uuid organization_id FK
        uuid user_id FK
        uuid session_id FK
        string notice_version
        json scopes
        bool accepted
        string ip
        string user_agent
        datetime created_at
    }
    exam_sessions {
        uuid id PK
    }
    organizations {
        uuid id PK
    }
    users {
        uuid id PK
    }
    ai_models ||--o{ ai_model_versions : "model_id"
    organizations |o--o{ ai_profiles : "organization_id"
    organizations ||--o{ integration_connections : "organization_id"
    organizations |o--o{ localization_strings : "organization_id"
    organizations |o--o{ retention_rules : "organization_id"
    organizations |o--o{ system_settings : "organization_id"
    organizations |o--o{ proctoring_policies : "organization_id"
    ai_profiles |o--o{ proctoring_policies : "ai_profile_id"
    organizations ||--o{ sync_jobs : "organization_id"
    integration_connections ||--o{ sync_jobs : "connection_id"
    organizations ||--o{ notifications : "organization_id"
    users |o--o{ notifications : "user_id"
    organizations ||--o{ consent_records : "organization_id"
    users ||--o{ consent_records : "user_id"
    exam_sessions |o--o{ consent_records : "session_id"
```

## Логические ссылки без FK

Ряд колонок `CHAR(36)` ссылаются на другие таблицы логически (без ограничения FK — чтобы удаление пользователя/медиа не блокировалось и не каскадировалось на историю): `*.created_by`, `*.updated_by`, `users.reference_photo_media_id`, `questions.media_file_id`, `identity_checks.reference_media_id/capture_media_id`, `exam_sessions.terminated_by`, `exam_assignments.assigned_by`, `answer_revisions.actor_id`, `incidents.escalated_by`, `session_messages.sender_id`, `appeals.decided_by`, `audit_logs.actor_id/organization_id`, `refresh_tokens.replaced_by_id`, `media_files.owner_id`.
