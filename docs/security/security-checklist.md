# Security checklist — ТЗ §22 и OWASP ASVS / Top 10 (§28)

Статусы: **Реализовано** — есть в коде `apps/api`; **Частично** — код есть, требуется настройка deployment/gateway или доменного сервиса; **Планируется** — зона доменного сервиса/инфраструктуры (ссылка на модуль). Файлы относительно `apps/api/app/`, если не указано иное.

## A. Требования ТЗ §22

| # | Требование §22 | Реализация | Файл(ы) | Статус |
|---|---|---|---|---|
| 1 | TLS 1.2+/1.3 | TLS-терминация на gateway; HSTS выставляется API в production/`COOKIE_SECURE` | `core/middleware.py::SecurityHeadersMiddleware`; `infra/docker`, `infra/helm` | Частично (gateway) |
| 2 | Argon2id/bcrypt для локальных паролей | Argon2id `t=3, m=64 MiB, p=2`, auto-rehash | `core/security.py::hash_password/verify_password/needs_rehash` | Реализовано |
| 3 | MFA для административных ролей | TOTP (pyotp), recovery-коды; `MFA_REQUIRED_FOR_ADMIN`; `MFA_PROTECTED` permissions → 403 `mfa_required`; запрет отключения | `api/v1/auth.py`, `api/deps.py::MFA_PROTECTED/require`, `services/auth.py` | Реализовано |
| 4 | Short-lived access + refresh rotation | access 15 мин; refresh 7 дней, ротация, `family_id`, reuse detection | `core/security.py`, `services/auth.py::refresh`, `models/auth.py::RefreshToken` | Реализовано |
| 5 | HttpOnly/Secure/SameSite cookies | `proctoring_refresh`: HttpOnly, Secure (prod), SameSite=Strict, Path `/api/v1/auth` | `api/v1/auth.py::_set_refresh_cookie` | Реализовано |
| 6 | CSRF | кастомный заголовок `X-Requested-With` при refresh по cookie + SameSite=Strict; прочие запросы — Bearer | `api/v1/auth.py::_csrf_guard` | Реализовано |
| 7 | CSP | `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; media-src blob: mediastream:; connect-src 'self' ws: wss: {minio}; object-src 'none'; base-uri 'self'; form-action 'self'` | `core/middleware.py::CSP` | Реализовано |
| 8 | HSTS | `max-age=31536000; includeSubDomains` в production | `core/middleware.py` | Реализовано |
| 9 | frame-ancestors | CSP `frame-ancestors 'none'` + `X-Frame-Options: DENY` | `core/middleware.py` | Реализовано |
| 10 | X-Content-Type-Options | `nosniff`; также `Referrer-Policy`, `Permissions-Policy`, COOP, `Cache-Control: no-store` | `core/middleware.py` | Реализовано |
| 11 | Rate limiting: auth | 10/60 на IP и на email; отдельно mfa/refresh | `core/ratelimit.py`, `api/v1/auth.py` | Реализовано |
| 12 | Rate limiting: upload | 60/60 (`check_rate_limit("upload")` в presign/complete/stream) | `core/ratelimit.py`; `api/v1/media.py` | Реализовано |
| 13 | Rate limiting: event ingestion | 600/60 на сессию | `core/ratelimit.py`; `api/v1/incidents.py` | Реализовано |
| 13a | Rate limiting: ход сессии | 240/60 — создание, system-check, согласие, старт, автосохранение, heartbeat, сдача | `core/ratelimit.py`; `api/v1/sessions.py` | Реализовано |
| 13b | Rate limiting: идентификация | 30/60 — сверка лица и выдача эталонного фото | `core/ratelimit.py`; `api/v1/identity.py` | Реализовано |
| 14 | Rate limiting: admin API | 300/60 | `core/ratelimit.py`; админ-роутеры | Частично |
| 15 | Secrets через Vault/K8s Secrets | все секреты только из env (`Settings`), `secret_ref` для интеграций, `.env.example` — заглушки | `core/config.py`, `models/admin.py::IntegrationConnection.secret_ref` | Реализовано (интеграция с Vault — deployment) |
| 16 | Audit: actor, action, object, old/new, IP/device, timestamp | `write_audit` + hash-chain; `correlation_id`, `user_agent`, `device` | `core/audit.py`, `models/admin.py::AuditLog` | Реализовано |
| 14a | Тайм-аут сеанса по бездействию | клиент выходит через 30 мин без действий; сервер не продлевает вход, если обновления токена не было дольше `SESSION_IDLE_MINUTES` — страхует случай «вкладку закрыли и вернулись позже» | `app/auth/useIdleLogout.ts`, `services/auth.py::refresh` | Реализовано |
| 15a | Секреты по умолчанию запрещены в production | старт прерывается, если `JWT_SECRET` или `MINIO_SECRET_KEY` совпадают со значениями из репозитория | `main.py::check_production_secrets` | Реализовано |
| 16a | Проверка загружаемых доказательств | размер ≤ `MAX_UPLOAD_BYTES` (64 МБ), формат по сигнатуре файла, а не по клиентскому Content-Type | `services/media.py::detect_media_format`, `api/v1/media.py` | Реализовано |
| 17 | Раздельные права на результаты и evidence/биометрию | `results:*`, `evidence:read/download`, `biometrics:read` — независимые permissions | `core/rbac.py`, [rbac-matrix.md](rbac-matrix.md) | Реализовано |
| 17a | Настройки прокторинга закрыты от студента | `policies:read` и `ai:read` отделены от `*:manage`; пороги детекторов и чувствительность видны только сотрудникам | `core/rbac.py`, `api/v1/policies.py`, `api/v1/ai.py` | Реализовано |
| 18 | Privacy by design: минимизация, purpose limitation, retention, аудит доступа | события вместо видео, event-based evidence, retention rules, аудит просмотра evidence | ADR-001/002/017, `models/admin.py::RetentionRule`, [data-flow-privacy.md](../architecture/data-flow-privacy.md) | Реализовано (retention worker — `worker/tasks/retention.py`, Планируется) |
| 19 | On-premise: все данные в инфраструктуре заказчика | Docker Compose/K8s, MySQL/Redis/MinIO/модели локально, внешние вызовы только к системам вуза | `infra/`, ADR-016 | Реализовано |
| 20 | AI-модель и policy version фиксируются при старте сессии | `policy_snapshot`, `ai_profile_snapshot`, `model_versions`, `*_version` | `models/exam.py::ExamSession`, ADR-014 | Реализовано (модель) / Частично (заполнение — sessions.py) |

## B. OWASP Top 10 (2021)

| Категория | Мера | Файл(ы) | Статус |
|---|---|---|---|
| A01 Broken Access Control | RBAC на backend, `ensure_same_org`, владение в сервисах, UUID против IDOR, WS-проверки | `api/deps.py`, `core/rbac.py`, `ws/routes.py` | Реализовано |
| A02 Cryptographic Failures | Argon2id, SHA-256 для refresh/evidence, TLS, SSE MinIO, шифрование ring buffer | `core/security.py`, `core/storage.py::_sse_args` | Реализовано / Частично (SSE флаг, TLS) |
| A03 Injection | ORM с параметрами, Pydantic-валидация, allow-list `event_type`, `ext` alnum | `schemas/*.py`, `core/states.py::event_index` | Реализовано |
| A04 Insecure Design | STRIDE threat model, human-in-the-loop, недоверенный клиент by design | [threat-model.md](threat-model.md), ADR-003 | Реализовано |
| A05 Security Misconfiguration | `/docs` выключен в production, security headers, non-root контейнеры, порты изоляции, `extra="ignore"` в Settings | `main.py`, `Dockerfile`, ADR-016 | Реализовано |
| A06 Vulnerable Components | `pip-audit`, `bandit`, `ruff S`, npm audit, SBOM, pinned `uv.lock` | `pyproject.toml [dev]`, CI (§26) | Частично (CI) |
| A07 Identification & Authentication Failures | lockout 8/15 мин, MFA, ротация refresh, reuse detection, одинаковые ответы при ошибке | `services/auth.py` | Реализовано |
| A08 Software & Data Integrity | hash-chain audit, SHA-256 evidence + `sha256_verified`, версии моделей с `sha256`, immutable images | `core/audit.py`, `models/admin.py::AIModelVersion.sha256` | Реализовано / Частично (worker verify) |
| A09 Logging & Monitoring Failures | structlog JSON + correlation_id, `scrub`, метрики §25, алерты | `core/logging.py`, `core/metrics.py`, [observability.md](../architecture/observability.md) | Реализовано |
| A10 SSRF | внешние URL только из конфигурации администратора; адаптеры с allow-list | ADR-008; `api/v1/integrations.py` | Планируется |

## C. OWASP ASVS (уровень 2, ключевые разделы)

| ASVS | Контроль | Реализация | Статус |
|---|---|---|---|
| V2 Authentication | 2.1 пароли ≥ 10 симв. (`ChangePasswordRequest.min_length=10`), 2.2 anti-automation (rate limit, lockout), 2.4 Argon2id, 2.7 OOB/TOTP, 2.8 одноразовые recovery-коды | `schemas/auth.py`, `services/auth.py`, `core/security.py` | Реализовано |
| V3 Session Management | 3.2 новые токены при входе, 3.3 отзыв при logout/смене пароля, 3.4 cookie-атрибуты, 3.5 token-based с ротацией, 3.7 повторная аутентификация (MFA) для чувствительных операций | `api/v1/auth.py`, `api/deps.py` | Реализовано |
| V4 Access Control | 4.1 deny by default, 4.2 защита от IDOR, 4.3 MFA для админ-функций | `api/deps.py::require` | Реализовано |
| V5 Validation | 5.1 Pydantic, 5.3 контекстное экранирование (JSON API), лимиты размеров (`max_length`, батчи ≤ 500) | `schemas/*` | Реализовано |
| V6 Cryptography | секреты из env/Vault, `secrets` CSPRNG, SHA-256 | `core/security.py` | Реализовано |
| V7 Error Handling & Logging | 7.1 без секретов в логах (`scrub`), 7.2 аудит auth-событий, 7.4 единый формат ошибок | `core/logging.py`, `core/errors.py`, `core/audit.py` | Реализовано |
| V8 Data Protection | 8.1 `Cache-Control: no-store`, 8.3 минимизация и retention, раздельные права на чувствительные данные | `core/middleware.py`, retention | Реализовано / Частично |
| V9 Communication | TLS 1.2+, HSTS | gateway | Частично |
| V10 Malicious Code | SBOM, dependency scan, immutable images | CI | Частично |
| V11 Business Logic | state machines `assert_transition`, идемпотентность, серверное время, лимиты попыток | `core/states.py`, `core/idempotency.py`, `core/time.py` | Реализовано |
| V12 Files & Resources | загрузка только через presigned URL с `Content-Type`, `ext` allow-list, размер в `size_bytes`, антивирус — опционально | `schemas/media.py`, `core/storage.py` | Реализовано / Частично |
| V13 API & Web Service | JSON API, CORS allow-list, версионирование `/api/v1`, rate limits | `main.py`, `core/ratelimit.py` | Реализовано |
| V14 Configuration | 12-factor `Settings`, `.env.example` без секретов, `/docs` off в prod, security headers | `core/config.py`, `main.py` | Реализовано |

## D. Контрольные проверки перед production (§31, §29)

- [ ] `JWT_SECRET`, пароли MySQL/MinIO, SMTP — из Vault/K8s Secrets; `.env` не в образе.
- [ ] `APP_ENV=production` (выключает `/docs`, включает HSTS и `Secure` cookie), `COOKIE_SECURE=true`, `COOKIE_DOMAIN` задан.
- [ ] `MINIO_SSE_ENABLED=true`; buckets приватные; `MINIO_PUBLIC_ENDPOINT` — через gateway с TLS.
- [ ] `CORS_ORIGINS` — только домены платформы; `TRUSTED_PROXIES` — адреса gateway.
- [ ] MySQL: runtime-учётка без DDL и без `DELETE/UPDATE` на `audit_logs`; TLS к БД; бэкап + PITR + restore test.
- [ ] Redis: пароль/ACL, без публичного порта; Sentinel/Cluster для Medium+.
- [ ] Gateway: TLS 1.2+/1.3, лимиты соединений/скорости, проверка `Origin` для WS, размер тела запроса.
- [ ] SAST/DAST/dependency scan в CI зелёные; SBOM опубликован; pentest выполнен, critical/high закрыты.
- [ ] `verify_chain` аудита проходит на production-like staging; ротация секретов описана в runbook.
- [ ] Retention, privacy notice (ru/kk/en), роли и апелляции утверждены.
