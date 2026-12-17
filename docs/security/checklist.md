# Чеклист безопасности и приватности

Документ входит в комплект поставки по ТЗ §32 («Threat model и security checklist»). Ориентир —
разделы OWASP ASVS 5.0 (V1–V17) и OWASP Top 10:2021 (ТЗ §28 «OWASP ASVS / OWASP Top 10
baseline»), дополнительно — требования ТЗ §22 и privacy by design. Чеклист **не является
формальной верификацией уровня ASVS**: номера отдельных требований ASVS не приводятся, пункты
сформулированы для этой системы. Угрозы и остаточные риски — [threat-model.md](threat-model.md);
результаты аудита 2026-10-20 (найденные и исправленные уязвимости, принятые риски) —
[audit-2026-10-20.md](audit-2026-10-20.md).

Статусы: **есть** — реализовано в коде (или в конфигурации репозитория) и может быть проверено по
ссылке; **частично** — реализовано не полностью или зависит от настроек развёртывания; **нет** — не
реализовано; **н/п** — неприменимо к текущей реализации. Пути указаны от корня репозитория;
`app/…` = `apps/api/app/…`, `web/…` = `apps/web/…`. Состояние — на 2026-09-29.

## V1. Кодирование и санитизация

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Запросы к БД только через параметризованный SQLAlchemy; сырой SQL — `text()` со связанными параметрами | есть | `app/*.py`, `app/observability.py` |
| Вывод в интерфейсе экранируется (React), `dangerouslySetInnerHTML` не используется для пользовательских данных | есть | `apps/web/src` |
| CSV-экспорт защищён от formula injection (`=`, `+`, `-`, `@`, `\t`, `\r`) | есть | `app/reports_api.py` (`csv_safe`) |
| Заголовок `Content-Disposition` строится безопасно (ASCII-имя + `filename*`) | есть | `app/media.py` (`content_disposition`) |
| Имена загружаемых файлов очищаются (без пути и управляющих символов, длина) | есть | `app/session_answers_api.py` (`safe_filename`) |

## V2. Валидация и бизнес-логика

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Все входные данные проходят схемы Pydantic с ограничениями длины и диапазонов | есть | `app/schemas.py`, `app/schemas_*.py` |
| Ограничения размеров JSON: ответ ≤ 64 КБ, payload события ≤ 8 КБ, детали ≤ 16 КБ, конфигурация интеграции ≤ 32 КБ | есть | `app/schemas.py` |
| Форма ответа проверяется по типу вопроса (422 `ANSWER_INVALID`) | есть | `app/session_answers_api.py`, `app/delivery_values.py` |
| Настройки политики проверяются схемой без лишних полей (422 `POLICY_SETTINGS_INVALID`) | есть | `app/policies_api.py`, `app/session_rules.py` (`PolicySettings`) |
| Бизнес-правила на сервере: окно экзамена, попытки, статусы, дедлайн + grace, одна незавершённая попытка | есть | `app/session_api.py`, `app/session_lifecycle_api.py`, `app/session_rules.py` |
| Идемпотентность критических операций (ответы, evidence, review, апелляции, синхронизация интеграций) и защита от гонок (уникальные ключи, блокировки строк, условные `UPDATE`) | есть | `app/session_answers_api.py`, `app/evidence_api.py`, `app/incident_api.py`, `app/appeals_api.py`, `app/integrations_api.py` |
| Серверное время — источник истины; окно допустимого времени событий [старт − 5 мин, сейчас + 120 с] | есть | `app/proctoring_api.py`, `app/config.py` |
| Серьёзность событий определяет сервер | есть | `app/event_catalog.py` |
| Защита от автоматизации: лимиты частоты (вход, MFA, refresh, загрузки, события, autosave, admin API) | есть | `app/rate_limit.py`, `app/auth_api.py` |

## V3. Безопасность веб-фронтенда

| Пункт | Статус | Где / комментарий |
|---|---|---|
| CSP без inline-скриптов: `script-src 'self' 'wasm-unsafe-eval'`, `connect-src 'self'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'` | частично | `web/nginx/app.conf`; остаётся `style-src 'unsafe-inline'` |
| HSTS | есть | `web/nginx.conf`, `web/nginx/app.conf`: `max-age=31536000` на https-ответах (TLS на шлюзе включён по умолчанию; за доверенным прокси — по `X-Forwarded-Proto`); без `includeSubDomains`/`preload` |
| `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy` (камера, микрофон, захват экрана — только `self`) | есть | `web/nginx/app.conf` |
| Cookie refresh: `HttpOnly`, `Secure` (вне development), `SameSite=Strict`, узкий `Path=/api/v1/auth` | есть | `app/accounts.py` (`set_session_cookies`) |
| Токены не хранятся в `localStorage`/`sessionStorage`; access-токен — только в памяти | есть | `web/src/api.ts` |
| Все скрипты, WASM и модели — с собственного origin (нет внешних CDN, SRI не требуется) | есть | `web/vite.config.ts`, `web/public/models` |
| Медиа отдаются с белым списком inline-типов, иначе `attachment` | есть | `app/media.py`, `app/media_api.py` |

## V4. API и веб-сервисы

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Версионированный префикс `/api/v1`; единый формат ошибок `{"detail": {"code", "message"}}` | частично | `app/errors.py`; часть старых эндпоинтов ещё отвечает строковым `detail` |
| OpenAPI и `/docs` отключены в production | есть | `app/main.py` |
| CORS не включён (только same-origin через шлюз) | есть | `app/main.py` (нет `CORSMiddleware`) |
| WebSocket: авторизация первым сообщением (токен не в URL), проверка области, перепроверка токена, закрытие 4401 | есть | `app/realtime.py`, [../api/websocket.md](../api/websocket.md) |
| Ответ 500 без деталей, с `correlation_id` | есть | `app/middleware.py`, `app/observability.py` |
| Корреляционный идентификатор `X-Correlation-Id` (валидация формата) | есть | `app/middleware.py` |

## V5. Работа с файлами

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Ограничения размера: evidence 50 МБ, снимок 2 МБ, файл ответа 10 МБ, вложение 5 МБ; тело API 1 МБ (шлюз: 1 МБ, 12 МБ для файлов и импорта, 50 МБ для evidence и снимков) | есть | `app/config.py`, `web/nginx/app.conf` |
| Проверка `Content-Length`, SHA-256 и сигнатуры (magic bytes) при загрузке | есть | `app/upload_stream.py` (размер, SHA-256), `app/evidence_rules.py` (WebM/MP4), `app/identity_rules.py` (JPEG/PNG), `app/session_answers_api.py`, `app/question_attachments_api.py` |
| Файлы хранятся вне веб-корня, в закрытом MinIO; ключи генерирует сервер | есть | `app/evidence_storage.py`, [ADR-005](../adr/ADR-005-mysql-minio.md) |
| Загрузка не держит транзакцию и соединение БД во время чтения тела | есть | `app/upload_stream.py`, `app/evidence_api.py`, `app/identity_api.py`, `app/session_answers_api.py` |
| Антивирусная проверка загружаемых файлов | нет | — |
| Удаление метаданных EXIF из снимков | нет | — |

## V6. Аутентификация

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Пароли — Argon2id (`pwdlib` recommended), хеширование в пуле потоков | есть | `app/security.py` |
| Политика паролей: 12–128 символов, без части e-mail и частых слов/последовательностей | есть | `app/password_policy.py` |
| Проверка пароля по базе утечек (HIBP и т. п.) | нет | только локальный список частых слов |
| Защита от перебора: лимит на учётную запись и на неудачные попытки с IP; одинаковый ответ и время для несуществующих пользователей | есть | `app/auth_api.py`, `app/security.py` |
| MFA (TOTP RFC 6238, ±1 шаг, запрет повтора кода) обязательна для административных ролей (`MFA_REQUIRED_ROLES`) | есть | `app/mfa.py`, `app/dependencies.py`, `app/auth_api.py` |
| Коды восстановления — одноразовые, хранятся как SHA-256 | есть | `app/mfa.py`, `users.mfa_recovery_codes` |
| Временный пароль → обязательная смена при первом входе (в т. ч. bootstrap-администратор) | есть | `app/dependencies.py`, `app/bootstrap.py` |
| Нет учётных записей и паролей по умолчанию | есть | `app/bootstrap.py` требует переменные окружения; `app/config.py` отклоняет dev-секреты вне development |
| Аудит входов, неудачных попыток, MFA, смены пароля | есть | `app/auth_api.py`, `app/account_api.py` |
| SSO (OIDC/SAML), LDAP/AD | нет | [ADR-008](../adr/ADR-008-adapter-layer.md) |

## V7. Управление сеансом

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Короткоживущий access-токен (15 мин) и ротация refresh-токена с обнаружением повторного использования | есть | `app/security.py`, `app/auth_api.py`, [ADR-010](../adr/ADR-010-refresh-token-cookie.md) |
| Выход отзывает refresh-семью и access-токен (denylist) | есть | `app/auth_api.py`, `app/token_denylist.py` |
| Истёкшие refresh-токены удаляются из БД (через сутки после истечения, пакетами по 1000) | есть | `app/token_retention.py` (задача worker'а `refresh_tokens_purged`), индекс `ix_refresh_tokens_expires` |
| Инвалидация всех сеансов при смене пароля, ролей, блокировке, сбросе MFA, деактивации организации | есть | `app/accounts.py`, `app/user_admin_api.py`, `app/dependencies.py` |
| Абсолютное ограничение длительности сеанса | нет | refresh-токен продлевается скользящим образом (7 дней от последнего обновления) |
| Повторная аутентификация для чувствительных действий (смена пароля — текущий пароль; отключение MFA — пароль и код) | есть | `app/account_api.py` |
| Поведение denylist при сбое Redis | частично | fail-open проверки с отзывом через `token_version` при сбое (`app/token_denylist.py`) |

## V8. Авторизация

| Пункт | Статус | Где / комментарий |
|---|---|---|
| RBAC на сервере для каждого эндпоинта (`require_permission`) | есть | `app/dependencies.py` |
| Область экзамена (владелец, `exam_staff`, `exams.oversee`), 404 для чужих объектов | есть | `app/authz.py`, [ADR-009](../adr/ADR-009-exam-scope-authorization.md) |
| Разделение «наблюдать» и «управлять» экзаменом (PROCTOR не управляет) | есть | `app/authz.py` (`manage=True`) |
| Раздельные права на результаты и биометрию (`identity.review`) (ТЗ §22) | есть | `app/identity_api.py`, `app/bootstrap.py` |
| Разделение обязанностей при апелляции | есть | `app/appeals_service.py` (`SEPARATION_OF_DUTIES`) |
| Студент работает только со своей сессией; риск и события ему недоступны | есть | `app/authz.py` (`owned_session`), `app/proctoring_api.py` |
| RBAC на фронтенде (скрытие недоступного) | есть | `web/src/lib/permissions.ts` |
| Защита последнего администратора | есть | `app/accounts.py` (`ensure_not_last_administrator`) |

## V9. Самодостаточные токены (JWT)

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Явный алгоритм (`HS256`), обязательные claims (`exp`, `iat`, `iss`, `sub`, `type`, `jti`), проверка издателя и типа токена (`access`/`refresh`/`mfa`) | есть | `app/security.py` |
| Медиа-токены подписываются отдельным ключом (выведен из `JWT_SECRET` с контекстом) и имеют собственный тип | есть | `app/media.py` |
| Состояние пользователя проверяется при каждом запросе (статус, организация, `token_version`) | есть | `app/dependencies.py` |
| Ротация ключа подписи без массового выхода пользователей | нет | один `JWT_SECRET`; смена ключа завершает все сеансы и ссылки |

## V10. OAuth и OIDC

н/п — OAuth/OIDC-вход не реализован ([ADR-008](../adr/ADR-008-adapter-layer.md)).

## V11. Криптография

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Случайные значения — `secrets`/`crypto.getRandomValues` | есть | `app/security.py`, `app/mfa.py`, `web/src/proctoring/evidenceBuffer.ts` |
| Секреты интеграций и TOTP — Fernet/MultiFernet с отдельным ключом и ротацией | есть | `app/integration_secrets.py`, `app/mfa.py` |
| Evidence на клиенте — AES-GCM-256, неизвлекаемые ключи WebCrypto | есть | `web/src/proctoring/evidenceBuffer.ts`, `evidenceUpload.ts` |
| Целостность файлов — SHA-256; порядок вопросов — HMAC-SHA256 с `SHUFFLE_KEY` | есть | `app/evidence_api.py`, `app/session_rules.py` |
| Хранилище ключей (Vault, KMS, Kubernetes Secrets) | нет | ключи в переменных окружения |

## V12. Защищённые соединения

| Пункт | Статус | Где / комментарий |
|---|---|---|
| TLS 1.2+/1.3 для пользователей | есть | TLS на шлюзе по умолчанию (`WEB_TLS=on`): TLS 1.2/1.3, шифры Mozilla intermediate, HTTP/2, 80 → 301 (`web/nginx/tls_params.conf`, `web/nginx/40-proctoring-gateway.sh`); сертификаты — `infra/tls/make-dev-cert.sh` или сертификаты организации |
| Шифрование внутренних соединений (API ↔ MySQL, Redis, MinIO) | нет | внутри изолированной сети развёртывания без TLS (`MINIO_SECURE=false` по умолчанию) |
| Доверие `X-Forwarded-*` только от шлюза | есть | `FORWARDED_ALLOW_IPS` = фиксированный адрес шлюза (`infra/docker/compose.yml`); шлюз перезаписывает `X-Forwarded-For` (`web/nginx/proxy_params.conf`); внешний прокси — только из `TRUSTED_PROXY_CIDRS` |

## V13. Конфигурация

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Вне development приложение не стартует с dev-секретами; compose требует все секреты | есть | `app/config.py`, `infra/docker/compose.yml` |
| Единственная публичная точка входа — шлюз; MySQL, Redis, MinIO не публикуются; сеть хранилищ `backend` без выхода наружу, шлюз в неё не входит | есть | `infra/docker/compose.yml` |
| Минимальные привилегии сервисов: MySQL — runtime-учётная запись только с DML, root только у `migrate`; MinIO — учётная запись с политикой одного bucket'а, root только у `minio-init` | есть | `infra/docker/mysql/initdb.d/10-proctoring-grants.sh`, `infra/docker/minio/minio-init.sh` |
| Контейнеры: непривилегированные пользователи, `no-new-privileges`, `cap_drop: ALL`, `read_only`, лимиты памяти, CPU и процессов, образы закреплены по digest, тег `latest` не используется | есть | `apps/api/Dockerfile`, `apps/web/Dockerfile`, `infra/docker/compose.yml` |
| Зависимости закреплены: `package-lock.json`, `requirements.lock` с хешами | есть | `apps/web/package-lock.json`, `apps/api/requirements.lock` |
| `server_tokens off`, заголовок `Server` uvicorn отключён | есть | `web/nginx/app.conf`, `apps/api/Dockerfile`, `infra/docker/compose.yml` |
| Сканирование: gitleaks, Trivy (fs, образы), pip-audit, npm audit | частично | `.github/workflows/ci.yml` — сканы в неблокирующем режиме |
| SBOM (ТЗ §26) | нет | — |

## V14. Защита данных

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Классификация данных (P0/P1/P2/B/S) | есть | [data-model.md](../architecture/data-model.md) |
| Бинарные данные — вне СУБД, в закрытом хранилище; ссылки короткоживущие | есть | [ADR-005](../adr/ADR-005-mysql-minio.md), [ADR-011](../adr/ADR-011-same-origin-media-delivery.md) |
| Чувствительные ответы не кэшируются (`Cache-Control: private, no-store` для медиа) | частично | медиа — да; для JSON-ответов API заголовок не задаётся явно |
| Retention evidence и биометрии с legal hold | есть | `app/evidence_retention.py`, `app/maintenance.py` |
| Retention остальных данных, удаление по запросу субъекта | нет | [data-model.md](../architecture/data-model.md), раздел 7 |
| Резервные копии зашифрованы (дамп MySQL, binlog, объекты evidence) | есть | `infra/backup/backup.sh` (`age`, запасной вариант — GPG AES-256), `docs/operations/backup-restore.md` |
| Восстановление, PITR и сверка evidence с метаданными | есть | `infra/backup/restore.sh`, `infra/backup/pitr.sh`, `infra/backup/evidence-reconcile.sh` |
| Шифрование хранилища на сервере (MinIO SSE, шифрование томов MySQL) | частично | SSE-S3 MinIO включено по умолчанию: встроенный KMS с обязательным `MINIO_KMS_SECRET_KEY`, шифрование bucket'а `MINIO_BUCKET_SSE=on` (`infra/docker/compose.yml`, `infra/docker/minio/minio-init.sh`, `docs/operations/deployment.md`); один ключ без онлайн-ротации, KES/внешний KMS не настроены; шифрование томов MySQL — настройка хоста |
| Минимизация ответов API (сокращённое представление пользователей для `users.read`) | есть | `app/accounts.py` (`user_response(detailed=False)`) |
| Локальные данные браузера | частично | evidence в IndexedDB зашифрованы; ответы и события до синхронизации — в открытом виде |

## V15. Безопасная разработка и архитектура

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Модель угроз, ADR, модель данных, model cards | есть | `docs/security/threat-model.md`, `docs/adr/`, `docs/architecture/`, `docs/ai/` |
| Проверки в CI: ruff, тесты API и фронтенда, сборка, проверка миграций на MySQL | есть | `.github/workflows/ci.yml` |
| Тесты API в CI на MySQL (точность времени, блокировки, триггеры) | есть | `.github/workflows/ci.yml` (`TEST_DATABASE_URL`, сервис `mysql:8.4`), [ADR-012](../adr/ADR-012-mysql-datetime6-read-committed.md) |
| Действия GitHub закреплены по SHA, минимальные права `GITHUB_TOKEN` | есть | `.github/workflows/ci.yml` |

## V16. Журналирование и обработка ошибок

| Пункт | Статус | Где / комментарий |
|---|---|---|
| Аудит: actor, action, object, old/new values, IP, User-Agent, `correlation_id`, время UTC (ТЗ §22) | есть | `app/audit.py`, `audit_logs` |
| Неизменяемость аудита, истории ответов, решений и событий прокторинга (триггеры MySQL) | есть | миграции `0001`, `0002`, `0008`, `0014` (`proctoring_events`) |
| Аудит доступа к evidence и биометрии (список, выдача ссылки, первый доступ) | есть | `app/evidence_api.py`, `app/identity_api.py`, `app/media_api.py` |
| Аудит действий, влияющих на результат (сдача, автосдача, завершение, оценивание, review, апелляции) | есть | `app/session_api.py`, `app/maintenance.py`, `app/proctor_control_api.py`, `app/grading_api.py`, `app/incident_api.py`, `app/appeals_api.py` |
| Структурированные JSON-логи с `correlation_id`, без query string и токенов | есть | API: `app/logging_config.py`, `--no-access-log`; шлюз: JSON-журнал без query string, медиа-токен замаскирован, `correlation_id` передаётся в API (`web/nginx.conf`) |
| Метрики и алерты (ТЗ §25) | частично | метрики Prometheus на внутреннем порту 9100 (`app/metrics.py`, `app/observability.py`); профиль compose `monitoring`: Prometheus с правилами алертов (`infra/monitoring/prometheus/rules/proctoring.yml`), Alertmanager, Grafana с дашбордами «экзамены», «API», «realtime», «хранилище», «AI», «инциденты» (`infra/monitoring/grafana/dashboards/`); Loki и OpenTelemetry не подключены |
| Внешнее защищённое хранилище журнала аудита (SIEM/WORM) | нет | — |

## V17. WebRTC

н/п — live-видео (WebRTC) не реализовано.

## OWASP Top 10:2021 — сводка

| Категория | Основные меры | Статус |
|---|---|---|
| A01 Broken Access Control | RBAC + область экзамена, 404 для чужих объектов, `owned_session`, разделение прав на биометрию, разделение обязанностей | есть |
| A02 Cryptographic Failures | Argon2id, Fernet, AES-GCM на клиенте, SHA-256, HttpOnly/Secure cookie, TLS 1.2/1.3 на шлюзе, SSE-S3 MinIO, шифрованные резервные копии; внутренние соединения без TLS, KMS MinIO с одним ключом | частично |
| A03 Injection | параметризованный SQL, Pydantic, защита CSV, CSP | есть |
| A04 Insecure Design | модель угроз, human-in-the-loop, идемпотентность, серверная severity, ADR | есть |
| A05 Security Misconfiguration | отказ от dev-секретов, OpenAPI off в production, заголовки безопасности, минимальные привилегии контейнеров и учётных записей; `style-src 'unsafe-inline'` | частично |
| A06 Vulnerable and Outdated Components | закреплённые версии и digest, pip-audit/npm audit/Trivy (неблокирующие) | частично |
| A07 Identification and Authentication Failures | лимиты, MFA для администраторов, политика паролей, ротация токенов | есть |
| A08 Software and Data Integrity Failures | SHA-256 файлов и моделей (тест), `requirements.lock` с хешами, неизменяемые таблицы; подписи образов нет | частично |
| A09 Security Logging and Monitoring Failures | неизменяемый аудит, JSON-логи, метрики; внешнего SIEM нет | частично |
| A10 Server-Side Request Forgery | проверка адресов интеграций при сохранении и функция проверки при подключении | есть |

## Privacy by design (ТЗ §2, §3, §16, §22)

| Принцип | Реализация | Статус |
|---|---|---|
| Минимизация сбора | Локальный AI в браузере; на сервер — события и метаданные, а не видеопоток; звук не записывается; клип только вокруг события-триггера (7 с до и после, видео камеры); сырые данные inference не передаются | есть |
| Ограничение цели | Данные прокторинга используются для review инцидентов; решения принимает человек; автоматических санкций нет ([ADR-003](../adr/ADR-003-human-in-the-loop.md)) | есть |
| Прозрачность и согласие | Версионированное согласие (`exams.consent_version` → `session_consents`) обязательно до проверки системы; студент видит состояние камеры, микрофона, экрана, сети | есть |
| Разделение биометрии | Снимки и эталон лица доступны только с `identity.review`; преподаватель их не видит; шаблон лица (эмбеддинг SFace) хранится только зашифрованным, фото эталона — в закрытом MinIO; эталон снимается с отдельным согласием на обработку биометрии (`FACE_CONSENT_VERSION`) и удаляется сбросом; сравнение — на сервере, решение при несовпадении — за человеком | есть |
| Ограничение хранения | Evidence — `retention_days` политики (30 дней по умолчанию), снимки — 30 дней; legal hold по статусам инцидентов; прочие данные — без автоматического retention | частично |
| Аудит доступа | Просмотр списков, выдача ссылок и первый доступ к evidence и снимкам аудируются | есть |
| Студент не видит риск-оценку | Риск только в канале проверяющих; студенту — подтверждённые инциденты без AI-метрик | есть |
| On-premise | Все данные и модели в инфраструктуре организации; внешних CDN и облачных сервисов нет. Исключение по выбору администратора — ИИ-генерация вопросов через внешний сервис alem.ai (профиль `ai-external`): уходят тема и язык, вопросы банка — только при `AI_QUESTIONS_SEND_BANK_QUESTIONS=true`, данных студентов нет; ключ — только у `question-ai`. Локальная модель (профиль `ai`) остаётся вариантом без исходящих вызовов | есть |
| Приспособления (accommodations) | Дополнительное время и отключение детекторов для студента фиксируются в снимке политики; клиент не запускает отключённые детекторы (`apps/web/src/proctoring/settings.ts`) | есть |
| Права субъекта данных (доступ, удаление) | Процедуры выгрузки и удаления данных по запросу не реализованы; неизменяемые таблицы требуют регламента DBA | нет |
