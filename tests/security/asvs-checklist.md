# OWASP ASVS 4.0 Level 2 — чек-лист реализации (ТЗ §22, §28 «OWASP ASVS / Top 10 baseline»)

Статус: ✅ реализовано в коде/инфре · ⚙️ конфигурация окружения · ⏳ запланировано/ручная проверка. Ссылки — на модули `apps/api/app/core/*` и инфраструктуру.

## V2 Аутентификация
| ASVS | Требование | Реализация | Статус |
|---|---|---|---|
| 2.1.1–2.1.7 | Пароли ≥ 12 символов, без усечения, проверка по словарям утечек | `core/security.py` (валидация пароля, Argon2id `argon2-cffi`), политика в `schemas/auth.py` | ✅ (словарь утечек ⏳) |
| 2.2.1 | Защита от перебора: rate limit, задержки | `core/ratelimit.py` (`check_rate_limit("auth")`, `RATE_LIMIT_AUTH=10/60`) + `limit_req zone=auth_zone` в `infra/docker/nginx/gateway.conf` | ✅ |
| 2.2.3 | Уведомление о входе/смене пароля | Notification service (`worker/tasks/notifications`) | ⏳ |
| 2.4.1–2.4.4 | Хэширование Argon2id/bcrypt с параметрами | `core/security.py` — Argon2id (`hash_password`/`verify_password`) | ✅ |
| 2.5.x | Восстановление пароля без секретных вопросов, одноразовые токены | `api/v1/auth.py` `/password` (смена), reset через одноразовую ссылку | ⏳ |
| 2.7.x | OTP/MFA: TOTP, защита от повторного использования | `core/security.py` + `pyotp` (`/auth/mfa/setup|enable|verify`), `MFA_REQUIRED_FOR_ADMIN=true` | ✅ |
| 2.8.x | Одноразовые верификаторы; секрет TOTP хранится защищённо | `mfa_secret` в БД, вывод только при setup | ✅ |
| 2.10.x | Сервисные учётные записи: секреты не в коде | `.env`/Vault/K8s Secret (`infra/helm/.../secret-ref.yaml`), `config.py` без дефолтов в production | ⚙️ |

## V3 Управление сессиями
| 3.2.1–3.2.3 | Новый токен при входе, невозможность повторного использования | JWT access 15 мин + refresh rotation 7 дн (`core/security.py` `create_token`/`rotate_refresh`), `/auth/logout` инвалидирует refresh | ✅ |
| 3.3.x | Logout завершает сессию, idle timeout | `/auth/logout`, refresh отзывается; access TTL 15 мин | ✅ |
| 3.4.x | Cookie: Secure, HttpOnly, SameSite, `__Host-` | `COOKIE_SECURE=true` в production, HttpOnly/SameSite=Lax в `api/v1/auth.py` | ⚙️ |
| 3.5.x | Токены: подпись, issuer/aud, короткий срок | `pyjwt` HS256 + `JWT_ISSUER`, `JWT_SECRET` ≥ 32 байт; в K8s — из Secret | ✅ |
| 3.7 | Повторная аутентификация для чувствительных операций | MFA-step-up для admin-действий (`mfa_passed` в `CurrentUser`, `core/rbac.py`) | ✅ |

## V4 Контроль доступа
| 4.1.1–4.1.5 | Единая точка проверки, deny by default, backend — граница доверия | `core/rbac.py` (`Perm`, `require()`), `api/deps.py` `CurrentUser`; `organization_id/user_id/role` никогда из тела запроса (backend-conventions §1) | ✅ |
| 4.2.1 | IDOR: владение объектом | `services.sessions.get_session_for_user`, фильтрация по `organization_id` | ✅ |
| 4.2.2 | CSRF | Bearer-токены в заголовке (не cookie-auth по умолчанию); при cookie — SameSite + CSRF-token; CSP `form-action 'self'` | ✅ |
| 4.3.1 | Админ-интерфейс с MFA | `MFA_REQUIRED_FOR_ADMIN` | ✅ |
| 4.3.3 | Разделение прав на результаты и evidence/биометрию | `Perm.RESULTS_READ` vs `Perm.EVIDENCE_READ`/`BIOMETRY_*` (`core/rbac.py`), аудит доступа к evidence (`services.media.presign_download`) | ✅ |

## V5 Валидация, кодирование
| 5.1.x | Валидация схем на входе | Pydantic v2 (`schemas/*`), лимиты длины, `extra="forbid"` для критичных схем | ✅ |
| 5.2.x | Санитизация HTML (вопросы/ответы) | Rich-text вопросов экранируется на клиенте (React) + CSP; серверная санитизация ⏳ | ⏳ |
| 5.3.3 | Output encoding / XSS | React (auto-escape), CSP без `unsafe-inline` для script | ✅ |
| 5.3.4 | SQL-инъекции | SQLAlchemy ORM/параметризованные запросы; `ruff S` (bandit) в CI | ✅ |
| 5.3.9 | SSRF | Интеграции (Platonus/LMS) — только allow-list URL из конфигурации (`services/integrations`) | ⚙️ |
| 5.5.x | Десериализация | Только JSON (`orjson`), Celery `accept_content=["json"]` | ✅ |

## V6 Криптография
| 6.2.x | Современные алгоритмы, ключи из секретов | Argon2id, HS256 (+ вариант RS256 через `JWT_ALGORITHM`), TLS 1.2+/1.3 (`nginx/tls.conf.example`), MinIO SSE (`MINIO_SSE_ENABLED`) | ✅/⚙️ |
| 6.4.x | Управление секретами | Vault/ExternalSecrets, ротация JWT — `docs/operations/deployment.md` | ⚙️ |

## V7 Обработка ошибок и логирование
| 7.1.1 | Нет PII/токенов в логах | `core/logging.py` (structlog, маскирование), promtail replace-stages | ✅ |
| 7.1.3–7.1.4 | Audit log: actor/action/object/old-new/IP/UA/ts | `core/audit.py` `write_audit` (ТЗ §22) | ✅ |
| 7.2.x | Логирование auth-событий | login/logout/mfa/password → audit | ✅ |
| 7.4.1 | Единый формат ошибок без stack trace | `core/errors.py` `install_error_handlers` | ✅ |
| 7.4.3 | Correlation ID | `core/middleware.py` `CorrelationIdMiddleware` (`X-Correlation-Id`) | ✅ |

## V8 Защита данных
| 8.1.x | Cache-Control для чувствительных ответов | `Cache-Control: no-store` (middleware, web nginx для index.html) | ✅ |
| 8.2.x | Клиентские данные: минимизация, IndexedDB только для очереди ответов/событий | `apps/web` offline queue; evidence — ring buffer в памяти | ✅ |
| 8.3.x | Retention, право на удаление, аудит доступа | `worker/tasks/retention.py`, `EVIDENCE_RETENTION_DAYS_DEFAULT`, аудит presign_download | ✅ |
| 8.3.4 | Инвентаризация PII/биометрии | `docs/security/threat-model.md`, data dictionary | ⏳ |

## V9 Коммуникации
| 9.1.x | TLS для всего клиентского трафика, HSTS | gateway/Ingress TLS, HSTS в `SecurityHeadersMiddleware` (production) и `tls.conf.example` | ⚙️ |
| 9.2.x | TLS внутри периметра | K8s NetworkPolicy (`networkpolicy.yaml`); mTLS/service mesh ⏳ | ⏳ |

## V10 Вредоносный код / целостность
| 10.3.x | Целостность зависимостей и сборок | `uv.lock`, `package-lock.json`, SBOM (`anchore/sbom-action`), образы по digest (`cd.yml`), Dependabot | ✅ |

## V11 Бизнес-логика
| 11.1.x | Ограничение частоты, идемпотентность, state machine | `core/ratelimit.py`, `core/idempotency.py`, `core/states.py` (`assert_transition`) | ✅ |
| 11.1.4 | Anti-automation | rate limit auth/upload/events/admin + gateway `limit_req` | ✅ |

## V12 Файлы
| 12.1.x | Лимит размера загрузок | `client_max_body_size 200m` (gateway), presigned PUT в MinIO с `content-length-range`, TTL 15 мин | ✅ |
| 12.3.x | Path traversal | Object key формируется сервером (`core/storage.py`, ТЗ §21), клиент ключ не задаёт | ✅ |
| 12.4.x | Хранение вне web-root, приватные bucket'ы | MinIO private (`minio-init.sh`), доступ только через presigned URL 120 с | ✅ |
| 12.5.x | Проверка типа файлов | `content_type` allow-list в `services.media.presign_upload` | ✅ |

## V13 API
| 13.1.x | JSON-only, версионирование, схема | `/api/v1`, Pydantic, OpenAPI | ✅ |
| 13.2.x | RESTful: методы, CORS allow-list | `CORS_ORIGINS` явный список (`main.py`) | ✅ |
| 13.5 | WebSocket: auth первым сообщением, origin | `ws/routes.py` (`auth` → `auth.ok`, 4401 при ошибке; токен не в query) | ✅ |

## V14 Конфигурация
| 14.1.x | Сборка воспроизводима, образы неизменяемы | Dockerfile multi-stage, `latest` запрещён (Helm guard, Terraform validation) | ✅ |
| 14.2.x | Зависимости актуальны, SCA | pip-audit, npm audit, trivy, Dependabot (`ci.yml`, `dependabot.yml`) | ✅ |
| 14.3.x | Отладочные режимы выключены в production | `docs_url=None` при `APP_ENV=production` (`main.py`); `/metrics` закрыт на gateway | ✅ |
| 14.4.x | Security headers | `SecurityHeadersMiddleware`, `apps/web/nginx.conf`, `gateway.conf` snippets; проверка `headers-check.sh` | ✅ |
| 14.5.x | Валидация Origin/Host | Ingress host-based routing; `TRUSTED_PROXIES` для `X-Forwarded-For` | ✅ |

Открытые пункты (⏳) включаются в план security review перед production (ТЗ §31).
