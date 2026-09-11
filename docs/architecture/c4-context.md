# C4 — уровень 1: контекст системы

Диаграмма показывает платформу как единое целое, её пользователей (§4) и внешние системы (§19, §6.1). Диаграммы контейнеров и компонентов — [c4-container.md](c4-container.md), [c4-component-api.md](c4-component-api.md).

```mermaid
flowchart TB
    classDef person fill:#08427b,color:#fff,stroke:#052e56
    classDef system fill:#1168bd,color:#fff,stroke:#0b4884
    classDef ext fill:#999,color:#fff,stroke:#666

    Student([Студент\nsystem check · идентификация · экзамен · апелляция]):::person
    Teacher([Преподаватель\nвопросы · экзамены · назначения · результаты · review]):::person
    Proctor([Проктор\nlive-наблюдение · очередь инцидентов · сообщения]):::person
    Admin([Администратор\nпользователи · политики · AI-пороги · интеграции · аудит]):::person
    Committee([Экзаменационная комиссия\nспорные случаи · итоговые решения · апелляции]):::person
    SuperAdmin([Super Admin — только SaaS\ntenants · branding · лимиты]):::person

    Platform[["Платформа онлайн-прокторинга\nтестирование · browser-side AI · event-based evidence ·\nRisk Engine · human-in-the-loop review · отчёты"]]:::system

    Platonus[Platonus\nстуденты · группы · дисциплины · экзамены · результаты]:::ext
    LMS[Moodle / LMS\nLTI 1.3 или REST]:::ext
    LDAP[LDAP / Active Directory\nLDAPS]:::ext
    SSO[OIDC / SAML2 IdP]:::ext
    SMTP[SMTP]:::ext
    SMS[SMS-провайдер]:::ext
    Vault[Vault / Kubernetes Secrets]:::ext
    Mon[Prometheus · Grafana · Loki · OTel Collector]:::ext

    Student -- "HTTPS / WSS, браузер Chrome/Edge" --> Platform
    Teacher -- "HTTPS / WSS" --> Platform
    Proctor -- "HTTPS / WSS" --> Platform
    Admin -- "HTTPS (MFA)" --> Platform
    Committee -- "HTTPS" --> Platform
    SuperAdmin -- "HTTPS (MFA, SaaS)" --> Platform

    Platform -- "sync студентов/групп/дисциплин, экспорт результатов (adapter)" --> Platonus
    Platform -- "LTI launch / REST, экспорт оценок" --> LMS
    Platform -- "аутентификация, импорт пользователей" --> LDAP
    Platform -- "OIDC code flow / SAML assertion" --> SSO
    Platform -- "email" --> SMTP
    Platform -- "SMS" --> SMS
    Vault -. "секреты (env / secret_ref)" .-> Platform
    Platform -. "/metrics, OTLP, JSON-логи" .-> Mon
```

## Акторы

| Актор | Интерфейс | Что делает (ТЗ) |
|---|---|---|
| Студент | Web-приложение в браузере; локальные AI-детекторы работают на его устройстве | §7: вход (локально/SSO), system check, согласие, face verification/liveness, screen share, экзамен с autosave, восстановление после потери сети, результаты, апелляция |
| Преподаватель | Web | §8: курсы, банки, экзамены, назначения, режим прокторинга и детекторы, risk score, evidence, review, экспорт, статистика |
| Проктор | Консоль проктора (WebSocket realtime) | §9: панель экзаменов, очередь по risk score, карточка студента, live-видео (где разрешено), подтверждение/отклонение AI-событий, ручные инциденты, предупреждения, эскалация |
| Администратор | Web (MFA) | §10: пользователи/роли/группы, LDAP/Platonus sync, SSO, политики, AI-модели и профили, retention, аудит, мониторинг, интеграции, локализация |
| Комиссия | Web | §4: спорные случаи, итоговые решения (`incidents:final`), апелляции (`appeals:decide`) |
| Super Admin | Web (MFA), только `SAAS_MODE` | §4: tenants, branding, системные лимиты |

## Внешние системы

| Система | Протокол | Адаптер / конфигурация | ТЗ |
|---|---|---|---|
| Platonus | REST (в пределах доступного API) | `integration_connections.provider = platonus`, `sync_jobs` (`platonus.students`, `platonus.results`), `POST /integrations/platonus/sync` | §19 |
| Moodle / LMS | LTI 1.3 либо REST/плагин | `moodle_lti`, `lms_rest` | §19 |
| LDAP / AD | LDAPS | `ldap`; `users.auth_provider = ldap` | §19, §22 |
| SSO | OIDC (предпочтительно), SAML2 (enterprise) | `oidc`, `saml`; `users.auth_provider`, `external_id` | §7, §19 |
| SMTP / SMS | SMTP, provider adapter | `SMTP_*`, `SMS_PROVIDER` | §19 |
| Vault / K8s Secrets | env, `secret_ref` | `IntegrationConnection.secret_ref`, все `*_SECRET`/`*_PASSWORD` через окружение | §22 |
| Observability | Prometheus scrape `/metrics`, OTLP gRPC, stdout JSON → Loki | `core/metrics.py`, `core/otel.py`, `core/logging.py` | §25 |

Все внешние интеграции проходят через adapter/provider layer (ADR-008); государственные биометрические базы не интегрируются (§3).
