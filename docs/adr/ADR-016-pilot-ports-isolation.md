# ADR-016: Порты пилотного стека и изоляция от других сервисов хоста

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §6.1, §21, §22, §24 (Pilot), §26 |

## Контекст

Пилот (до 500 concurrent, §24) разворачивается Docker Compose на хосте, где уже работают другие сервисы (типичные порты 80/443, 3306, 6379, 9000, 9090, 3000 могут быть заняты). MinIO не должен быть публично открыт напрямую (§21); секреты — только через окружение (§22); образы — immutable и от непривилегированного пользователя (§26).

## Решение

### Порты хоста (`.env.example`)

| Сервис | Порт хоста | Порт контейнера | Назначение |
|---|---|---|---|
| Gateway (Nginx) | `GATEWAY_HTTPS_PORT=8088` (TLS), `GATEWAY_HTTP_PORT=8080` | 443 / 80 | единая точка входа: web, `/api/v1`, `/api/v1/ws`, `/models` |
| API (uvicorn) | `API_PORT=8010` | 8000 | прямой доступ только для отладки |
| Web dev-server (Vite) | `WEB_DEV_PORT=5174` | 5174 | только development |
| MySQL 8 | `MYSQL_PORT=3307` | 3306 | клиентские утилиты/бэкап |
| Redis | `REDIS_PORT=6380` | 6379 | отладка |
| MinIO S3 | `MINIO_PORT=9010` | 9000 | presigned URL через `MINIO_PUBLIC_ENDPOINT` |
| MinIO Console | `MINIO_CONSOLE_PORT=9011` | 9001 | администрирование |
| Prometheus | `PROMETHEUS_PORT=9091` | 9090 | метрики |
| Grafana | `GRAFANA_PORT=3031` | 3000 | дашборды §25 |
| Loki | `LOKI_PORT=3100` | 3100 | логи |

Внутри compose-сети сервисы обращаются друг к другу по именам и стандартным портам (`mysql:3306`, `redis:6379`, `minio:9000`), поэтому смена host-портов не затрагивает конфигурацию приложения (`DATABASE_URL=mysql+aiomysql://…@mysql:3306/…`, `REDIS_URL=redis://redis:6379/0`, `MINIO_ENDPOINT=http://minio:9000`).

### Изоляция
1. Все хост-порты нестандартные (смещены на +1…+31 от дефолтных) и вынесены в `.env` — конфликт устраняется правкой одной переменной.
2. Наружу через gateway публикуются только web и API; MySQL/Redis/MinIO/Prometheus/Loki привязываются к `127.0.0.1` (рекомендация для compose-файла), MinIO для браузера доступен через `MINIO_PUBLIC_ENDPOINT` (в пилоте `http://localhost:9010`; в production — путь `/s3/` на gateway с TLS).
3. Разделение учёток БД: `DATABASE_URL` (runtime, без DDL) и `MIGRATION_DATABASE_URL` (root/DDL, только для `alembic upgrade`).
4. Redis-базы разнесены: `/0` — pub/sub, rate limit, idempotency; `/1` — Celery broker; `/2` — result backend.
5. Контейнеры работают от `proctoring` (uid 10001); секреты — заглушки в `.env.example`, реальные — Vault/K8s Secrets.
6. CORS ограничен `CORS_ORIGINS=http://localhost:5174,https://localhost:8088,http://localhost:8080`; `trusted_proxies` — только `127.0.0.1, ::1` (X-Forwarded-For принимается от gateway).
7. Health/readiness (`/api/v1/health`, `/api/v1/ready`) используются Compose healthcheck и в дальнейшем Kubernetes-probes.

## Причина

Пилот должен подниматься на общем хосте вуза без остановки существующих сервисов и без открытия внутренних компонентов в сеть; те же переменные переиспользуются в Helm-манифестах production (§6.1 Deployment).

## Последствия

**Положительные:** `make up` работает «из коробки» рядом с другими стеками; наружу — один порт gateway; единая схема переменных для dev/staging/prod.

**Отрицательные / риски:** нестандартные порты нужно помнить при подключении инструментов (описаны в `.env.example` и `docs/operations/deployment.md`); presigned URL MinIO содержит host-порт 9010 — при смене нужно обновить `MINIO_PUBLIC_ENDPOINT` и CSP `connect-src` (формируется из него автоматически в `SecurityHeadersMiddleware`).

## Ссылки на код

- `.env.example` — блок «Порты хоста», `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `REDIS_URL`, `CELERY_*`, `MINIO_*`, `CORS_ORIGINS`.
- `apps/api/app/core/config.py` — `cors_origins`, `trusted_proxies`, `minio_public_endpoint`.
- `apps/api/app/core/middleware.py` — `client_ip` (trusted proxies), CSP `connect-src … {minio}`.
- `apps/api/Dockerfile`, `apps/worker/Dockerfile` — `USER proctoring`, `EXPOSE 8000`, `HEALTHCHECK`.
- `Makefile` — `COMPOSE := docker compose --env-file .env -f infra/docker/compose.yml`.

## Связанные ADR

ADR-005, ADR-006, ADR-015.
