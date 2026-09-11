# ADR-011: Аутентификация — JWT access 15 мин, refresh rotation с обнаружением reuse, cookie + тело, CSRF-заголовок, MFA TOTP для администраторов

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §4, §7, §17 (Auth), §18, §22 |

## Контекст

ТЗ §22: Argon2id/bcrypt для локальных паролей; MFA для административных ролей; short-lived access token + refresh rotation либо secure sessions; HttpOnly/Secure/SameSite cookies при cookie-auth; CSRF; rate limiting для auth. §4: сервер не доверяет роли, tenant_id или user_id из клиента. API stateless (§17), WebSocket требует аутентификации без токена в URL (§18, §25 — токены не должны попадать в логи).

## Решение

### Пароли
Argon2id (`argon2-cffi`, `time_cost=3, memory_cost=64 MiB, parallelism=2`), прозрачный rehash при изменении параметров. При неверном пароле выполняется фиктивная проверка с константным хэшем (защита от перечисления пользователей по времени ответа). Блокировка после 8 неудачных попыток на 15 минут (`failed_logins`, `locked_until`); неудачные попытки аудируются.

### Access token
JWT HS256 (`JWT_SECRET` ≥ 32 байт, `JWT_ISSUER`), срок **15 минут** (`ACCESS_TOKEN_MINUTES`). Claims: `sub` (user id), `org`, `roles`, `mfa` (bool), `type=access`, `iat/exp/iss/jti`. Передаётся в `Authorization: Bearer`. На каждом запросе пользователь **перечитывается из БД** (`load_user`): деактивированный пользователь и расхождение `org` в токене с БД → 401 (§4 — сервер не доверяет tenant из токена).

### Refresh token и ротация
Непрозрачный токен `secrets.token_urlsafe(48)`, в БД хранится только SHA-256 (`refresh_tokens.token_hash`), срок 7 дней (`REFRESH_TOKEN_DAYS`). Каждый токен принадлежит **семейству** (`family_id`); при `POST /auth/refresh` старый токен помечается `revoked_at`, выдаётся новый с тем же `family_id` и `replaced_by_id`. **Reuse detection:** предъявление уже отозванного токена отзывает всё семейство и пишет аудит `auth.refresh_reuse_detected` → 401 `refresh_reused`. `mfa_passed` наследуется по семейству. Logout отзывает текущий токен или все (`?everywhere=true`); смена пароля отзывает все.

### Доставка refresh: cookie и тело
Refresh возвращается **одновременно** в теле (`TokenPair.refresh_token`, для SPA/мобильных клиентов, хранящих его в памяти/IndexedDB) и в cookie `proctoring_refresh`: `HttpOnly`, `Secure` (в production или `COOKIE_SECURE=true`), `SameSite=Strict`, `Path=/api/v1/auth`, `Max-Age=7d`. Cookie не отправляется на прочие пути API.

### CSRF
Если `/auth/refresh` вызывается **по cookie** (без токена в теле), требуется кастомный заголовок `X-Requested-With` (`_csrf_guard`) — браузер не добавит его при cross-site запросе, а `SameSite=Strict` даёт второй барьер. Ответы API — `Cache-Control: no-store`; CSP/HSTS/frame-ancestors — в `SecurityHeadersMiddleware`.

### MFA (TOTP)
`POST /auth/mfa/setup` → секрет и `otpauth://` URI; `POST /auth/mfa/enable` с кодом → включение и 8 recovery-кодов (хранятся хэшами). Для ролей `admin`/`super_admin` при `MFA_REQUIRED_FOR_ADMIN=true`:
- login с включённым MFA возвращает `mfa_required=true` и короткоживущий `mfa_token` (`type=mfa`, 5 мин) → `POST /auth/mfa/verify` (TOTP `valid_window=1` или recovery-код) → полноценные токены с `mfa=true`;
- admin **без** настроенного MFA получает токены с `mfa=false` и `mfa_setup_required=true`: он может войти и настроить MFA, но все permissions из `MFA_PROTECTED` (`users:write, roles:manage, groups:manage, orgs:manage, policies:manage, ai:manage, settings:manage, integrations:manage, retention:manage, localization:manage, audit:read, results:override, tenants:manage, branding:manage, biometrics:read`) возвращают 403 `mfa_required` (`deps.require`);
- отключить MFA администратор не может (403 `mfa_required`).

### Rate limiting
`RATE_LIMIT_AUTH=10/60` на IP и на `login:{email}`; отдельные ключи для `mfa:{ip}` и `refresh:{ip}`.

### WebSocket
Access token передаётся первым сообщением `{"type":"auth","token":…}` после открытия соединения, не в query (ADR-012).

## Причина

Короткий access + ротация refresh соответствует §22 и позволяет stateless-репликам (ADR-006) не обращаться к хранилищу сессий, при этом деактивация/смена организации проверяются по БД на каждом запросе. Семейства токенов — стандартная защита от кражи refresh. Двойная доставка refresh поддерживает и браузерный SPA (cookie, XSS-устойчивость), и клиенты без cookie. Разделение «вход» и «MFA-подтверждённый вход» позволяет требовать MFA только для опасных операций, не ломая onboarding администратора.

Альтернативы: server-side sessions в Redis (отклонены — дополнительная зависимость на каждый запрос), RS256/JWKS (отложено до появления нескольких издателей), WebAuthn (отложено).

## Последствия

**Положительные:** соответствие §22; компрометация refresh обнаруживается; admin-операции защищены вторым фактором; аудит всех auth-событий (ADR-010).

**Отрицательные / риски и меры:**
- Access token нельзя отозвать до истечения 15 минут — но проверка `is_active`/`org` по БД на каждом запросе фактически блокирует деактивированного пользователя.
- HS256 — общий секрет у всех реплик и worker; ротация секрета инвалидирует все access-токены (refresh продолжает работать). Секрет — только из Vault/K8s Secret (§22).
- Refresh в теле ответа может попасть в память XSS-скрипта; мера — CSP `default-src 'self'` без `unsafe-eval`, `Cache-Control: no-store`, короткий срок и reuse detection.
- `SameSite=Strict` ломает сценарий «переход по внешней ссылке с автоматическим refresh» — приемлемо для экзаменационной платформы.

## Ссылки на код

- `apps/api/app/core/security.py` — `hash_password/verify_password/needs_rehash`, `create_access_token`, `create_mfa_token`, `decode_token`, `generate_refresh_token/hash_token`, `verify_mfa_code`, `generate_recovery_codes`.
- `apps/api/app/services/auth.py` — `login`, `issue_tokens`, `verify_mfa_login`, `refresh` (reuse detection), `logout`, `change_password`; `LOCK_AFTER_FAILURES=8`, `LOCK_MINUTES=15`.
- `apps/api/app/api/v1/auth.py` — `/auth/login`, `/auth/mfa/verify`, `/auth/refresh`, `/auth/logout`, `/auth/me`, `/auth/mfa/setup|enable|disable`, `/auth/password`; `REFRESH_COOKIE`, `_set_refresh_cookie`, `_csrf_guard`.
- `apps/api/app/api/deps.py` — `MFA_PROTECTED`, `get_current_user` (проверка `org`), `require()`.
- `apps/api/app/models/auth.py::RefreshToken`, `User.mfa_*`, `failed_logins`, `locked_until`.
- `apps/api/app/core/config.py` — `access_token_minutes=15`, `refresh_token_days=7`, `mfa_token_minutes=5`, `mfa_required_for_admin`, `cookie_secure`, `rate_limit_auth`.
- `apps/api/app/core/middleware.py::SecurityHeadersMiddleware`.

## Связанные ADR

ADR-006, ADR-010, ADR-012, ADR-018.
