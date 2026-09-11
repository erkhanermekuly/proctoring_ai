# Потоки данных и приватность (ТЗ §22, §3, §12, §16, §21, §28)

Документ описывает, какие персональные данные обрабатываются, где они находятся на каждом этапе, кто имеет к ним доступ и как реализованы принципы privacy by design: минимизация, ограничение цели, retention, аудит доступа (§22).

## Категории данных

| Категория | Примеры | Где хранится | Срок (по умолчанию) | Доступ |
|---|---|---|---|---|
| Учётные данные | email, ФИО, `student_id`, роли, `auth_provider`, хэш пароля (Argon2id), TOTP-секрет | MySQL `users`, `user_roles` | пока активна учётная запись | `users:read/write` (MFA для write) |
| Согласия | версия privacy notice, scopes (camera, mic, screen, biometric), IP/UA | MySQL `consent_records`, `exam_sessions.consent_*` | как аудит | `audit:read` |
| Ответы и результаты | ответы, ревизии, оценки | MySQL `student_answers`, `answer_revisions`, `exam_sessions.score` | по политике вуза (не удаляются retention автоматически) | `results:read_own` (студент), `results:read/grade` |
| Видео/аудио/экран во время экзамена | сырые кадры и звук | **только устройство студента** (память воркеров, encrypted ring buffer) | секунды (ring buffer 5–10 с) | никто на сервере |
| События прокторинга | тип, время, confidence, quality, payload детектора (bbox, углы, громкость) | MySQL `proctoring_events` | `events`: 365 дней | `incidents:read`, `risk:read` |
| Evidence-клипы | видео/аудио/экран вокруг события | MinIO `evidence` (SSE) + метаданные в `media_files` | `evidence`: 90 дней; `keep_confirmed_incidents`; `legal_hold` | `evidence:read` (просмотр), `evidence:download` — аудируются |
| Биометрия | эталонное фото, снимки identity check, эмбеддинги (если `store_biometric_template`) | MinIO (`identity_capture`), `users.reference_photo_media_id`, `identity_checks` | `identity_capture`: 30 дней; шаблон — только при организационной необходимости (§12) | `biometrics:read` (раздельное право, MFA) |
| Риск и инциденты | score, факторы, решения review, комментарии | MySQL `session_risk`, `risk_snapshots`, `incidents`, `incident_reviews` | вместе с сессией | `risk:read`, `incidents:read/review` |
| Live-видео | поток камеры/экрана проктору | транзит (WebRTC при необходимости), не сохраняется | — | только режимы Manual/Hybrid, `privacy.live_video_allowed`, `proctor:live` |
| Технические метаданные | IP, User-Agent, устройство, backend AI, сеть | `exam_sessions.ip/user_agent/client_info`, `audit_logs` | как сессия / аудит 730 дней | `sessions:read`, `audit:read` |
| Логи и метрики | correlation_id, маршруты, латентность | Loki / Prometheus | по политике эксплуатации | инженеры; **без PII и токенов** (`scrub`) |

## Поток данных экзамена

```mermaid
flowchart LR
    classDef dev fill:#fff3e0,stroke:#ef6c00
    classDef srv fill:#e3f2fd,stroke:#1565c0
    classDef store fill:#e8f5e9,stroke:#2e7d32
    classDef human fill:#f3e5f5,stroke:#6a1b9a

    subgraph Device["Устройство студента (данные не покидают устройство)"]
        Cam[Камера · микрофон · экран]:::dev
        Det[Детекторы в Web Workers]:::dev
        RB[Encrypted ring buffer\n5–10 с]:::dev
        Q[IndexedDB: ответы · события · очередь evidence]:::dev
        Cam --> Det
        Cam --> RB
        Det -- "события (метаданные)" --> Q
        Det -- "evidence_trigger" --> RB
    end
    Q -- "1. события: type, ts, confidence, quality, payload" --> API[API]:::srv
    Q -- "2. ответы (autosave)" --> API
    RB -- "3. клип вокруг события (presigned PUT, SSE)" --> MinIO[(MinIO evidence)]:::store
    API --> DB[(MySQL: события, инциденты, риск, ответы)]:::store
    API -- "4. метаданные клипа: sha256, codec, duration, object_key" --> DB
    DB -- "5. очередь по риску, факторы" --> Proctor([Проктор]):::human
    MinIO -- "6. presigned GET 120 с (аудит)" --> Proctor
    Proctor -- "7. решение review (append-only)" --> DB
    DB -- "8. результат, инциденты, апелляция" --> Student([Студент]):::human
    DB -- "9. retention worker" --> MinIO
```

**Что не передаётся на сервер:** непрерывное видео/аудио, покадровые landmarks/эмбеддинги, содержимое экрана вне клипов (§13, §24). Screen stream/frames доступны проктору только при `screen_monitoring` (§9).

## Принципы и их реализация

### Минимизация данных
- События вместо потока (ADR-001); клипы вместо записи (ADR-002); `payload_json` детектора ограничивается агрегатами (bbox/углы/громкость), без изображений.
- Биометрический шаблон хранится только при `policy.identity.store_biometric_template = true` (§12), по умолчанию `false` в шаблонах политик.
- Логи проходят `scrub()`: пароли, токены, secret, cookie, OTP, JWT, email маскируются; `audit_logs.old/new_values` — тоже.
- Presigned URL не содержат PII; object key использует UUID.

### Ограничение цели
- Роли и permissions разделяют доступ к результатам (`results:*`), evidence (`evidence:read/download`) и биометрии (`biometrics:read`) — §22 «раздельные права» (см. [../security/rbac-matrix.md](../security/rbac-matrix.md)).
- Живое видео — только в режимах Manual/Hybrid и только при `live_video_allowed`; Full AI/Recorded Review не показывают live (§5, §9).
- Данные исследований (§37) используются обезличенно, экспорт — отдельная процедура с аудитом.

### Прозрачность и согласие
- Перед экзаменом показывается политика обработки данных и privacy notice (`policy.privacy.notice_version`), факт согласия/уведомления фиксируется в `consent_records` и `exam_sessions.consent_version/consent_accepted_at` (§7); шаблон уведомления ru/kk/en — [../security/privacy-notice-template.md](../security/privacy-notice-template.md).
- Студент видит статус камеры, микрофона, screen share и сети (`sensor.status`, §27); скрытая запись исключена (§3).
- Предупреждения — нейтральные, без обвинений (§27).

### Retention
| Цель (`retention_rules.target`) | По умолчанию | Особенности |
|---|---|---|
| `evidence` | 90 дней (`EVIDENCE_RETENTION_DAYS_DEFAULT`) | `keep_confirmed_incidents`, `legal_hold` (Object Lock), `min_quality` |
| `identity_capture` | 30 дней | снимки идентификации |
| `exports` | 30 дней | отчёты/выгрузки в bucket `exports` |
| `audit` | 730 дней | hash-chain; удаление префиксами с якорем (ADR-010) |
| `events` | 365 дней | `proctoring_events` |
| `notifications` | 90 дней | |

Правила переопределяются на уровне организации; применяет `worker.tasks.retention.apply_retention` (ежедневно 02:30 UTC), результат — `RetentionResult {checked, deleted, skipped_legal_hold, skipped_confirmed, failed}` и аудит.

### Аудит доступа
- Просмотр/скачивание evidence (`media.presign_download`), доступ к биометрии, экспорт отчётов, изменение результатов, review, изменение политик/ролей — `write_audit` с actor, action, object, old/new, IP/device, correlation_id (ADR-010).
- Доступ к аудиту — `audit:read` с MFA.

### Хранение и передача
- TLS 1.2+/1.3 на gateway; HSTS; CSP; cookies `HttpOnly/Secure/SameSite=Strict` (ADR-011).
- MinIO: SSE AES256 (`MINIO_SSE_ENABLED=true` в production), клипы дополнительно зашифрованы на клиенте (`encrypted_client_side`), MinIO не публикуется напрямую (§21).
- MySQL: шифрование at-rest средствами СУБД/диска (deployment); бэкапы и binlog с тем же уровнем защиты (§26).
- On-premise: все компоненты (MySQL, Redis, MinIO, модели) — в инфраструктуре заказчика; внешние вызовы — только к системам вуза через адаптеры (ADR-008).

## Права субъекта данных (процедуры)

| Запрос | Реализация |
|---|---|
| Доступ к своим данным | студент: `GET /reports/sessions/{id}` (`results:read_own`), собственные инциденты и апелляции |
| Исправление | учётные данные — через администратора/синхронизацию с Platonus/LDAP; ответы после отправки — только `results:override` с аудитом (§11) |
| Удаление | по истечении retention автоматически; досрочно — процедура администратора (удаление evidence по префиксу `tenant/{org}/exam/{exam}/session/{session}`), с учётом `legal_hold` и незавершённых апелляций |
| Возражение против биометрии | политика без face verification (`identity.face_verification=false`) или `accommodations`; `biometric_consent_at` |

## Остаточные риски

- Payload детекторов может содержать косвенные признаки (например, положение головы) — не является биометрическим шаблоном, но хранится 365 дней; при необходимости сокращается retention `events`.
- Клип экрана может содержать чужие персональные данные (открытые окна) — политика `evidence.screen_clips` отключаема; студент предупреждается о необходимости закрыть посторонние приложения.
- Live-видео транзитом через сервер (если включён WebRTC-релей) — не сохраняется, но требует TLS/DTLS; описано в deployment.
