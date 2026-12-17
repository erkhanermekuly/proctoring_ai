# Платформа онлайн-прокторинга

Монорепозиторий университетской платформы контролируемых дистанционных экзаменов. Главный источник требований — `ТЗ_Система_онлайн_прокторинга_AI_полная_версия.pdf`; порядок инженерной работы закреплён в `master promt.md`; контракты API и клиентских модулей — в `docs/api/contracts.md`; эксплуатация — в `docs/operations/`.

## Быстрый старт (чистый сервер, Docker Engine 24+ с Compose v2.24+)

Камера, микрофон, демонстрация экрана и `crypto.subtle` доступны браузеру только в защищённом контексте, поэтому стек сразу поднимается с TLS в веб-шлюзе (443, редирект с 80). Все команды — из корня репозитория, значение `-p` совпадает с `COMPOSE_PROJECT_NAME` в `.env` и уникально на хосте.

```bash
cd /opt/proctoring                                                  # клон репозитория или распакованный комплект поставки
infra/scripts/generate-env.sh .env && vi .env                       # production-значения + сгенерированные секреты; проверьте BOOTSTRAP_*, WEB_*
infra/tls/make-dev-cert.sh --dns exam.university.local --ip 192.0.2.26   # либо сертификат вуза / Let's Encrypt (docs/operations/tls.md)
sudo chown 101:101 infra/tls/certs/tls.key && sudo chmod 0400 infra/tls/certs/tls.key
docker compose --env-file .env -p proctoring -f infra/docker/compose.yml up -d --build --wait
read -rs BOOTSTRAP_ADMIN_PASSWORD && export BOOTSTRAP_ADMIN_PASSWORD   # пароль не попадает в argv и историю
docker compose --env-file .env -p proctoring -f infra/docker/compose.yml --profile bootstrap run --rm bootstrap
unset BOOTSTRAP_ADMIN_PASSWORD
curl -fsS --cacert infra/tls/certs/ca.crt https://192.0.2.26/api/v1/ready
```

Первая сборка занимает ~10 минут: MinIO и mc собираются из закреплённых исходников (upstream больше не публикует образы). Для серверов без интернета — `infra/release/make-bundle.sh` / `load-bundle.sh` и `compose.offline.yml` (docs/operations/deployment.md). При учебном сертификате `ca.crt` устанавливается в доверенные корневые на машинах студентов (инструкция печатается скриптом).

Первый вход: откройте `https://<адрес сервера>/`, введите e-mail `BOOTSTRAP_ADMIN_EMAIL` и введённый пароль; организация на странице входа задана при сборке (`VITE_ORGANIZATION`, по умолчанию `BOOTSTRAP_ORGANIZATION_SLUG`, т. е. `university`), поле «Организация» появляется только при пустом `VITE_ORGANIZATION=`. Система сразу потребует сменить пароль, затем подключить MFA (TOTP): отсканируйте QR-код приложением-аутентификатором, подтвердите код и сохраните коды восстановления. После этого открывается администрирование.

Что где после запуска:

- единственная публичная точка входа — шлюз `web` (443/80); API, MySQL, Redis и MinIO наружу не публикуются, внутренняя сеть `backend` без выхода наружу;
- API: `https://<хост>/api/v1/health`, `/api/v1/ready` (MySQL, Redis, MinIO); OpenAPI — `/api/v1/docs` только при `APP_ENV != production`;
- файлы evidence и снимки личности браузер получает через API (`/api/v1/media/<token>`), MinIO закрыт; объекты шифруются на стороне сервера (SSE-S3, ключ `MINIO_KMS_SECRET_KEY` храните в хранилище секретов — без него данные тома MinIO не прочитать);
- метрики — внутренний порт 9100 у `api` и `worker`; мониторинг — `--profile monitoring` (Prometheus, Alertmanager, Grafana на `127.0.0.1`, docs/operations/monitoring.md).

Обновление: бэкап → новая версия (`APP_VERSION`) → `up -d --build --wait` (сначала одноразовый `migrate`) → повторный `bootstrap` без пароля (новые права системных ролей) → назначение сотрудников экзаменов после обновления с версии до миграции 0012. Подробно, включая разовые шаги перехода на эту версию инфраструктуры, — docs/operations/deployment.md.

Резервное копирование: `infra/backup/backup.sh` (дамп + binlog по `server_uuid` + поштучно зашифрованные объекты evidence по штампам), `restore.sh`, `pitr.sh`, `evidence-reconcile.sh`; учения с замерами — docs/operations/backup-restore.md.

## Что реализовано

- **Аутентификация**: JWT access-токены (15 мин) в памяти клиента, refresh-токен только в HttpOnly-cookie с ротацией и детектом повторного использования, CSRF-заголовок для cookie-flow, MFA для административных ролей, лимиты входа по учётной записи и по IP (настраиваются: `LOGIN_RATE_LIMIT_PER_MINUTE`, `LOGIN_IP_RATE_LIMIT_PER_MINUTE`).
- **RBAC и область доступа**: permission задаёт действие, `exam_staff`/владелец/`exams.oversee` — область. Преподаватель и проктор видят только свои экзамены; биометрия (`identity.review`) отделена от результатов.
- **Exam Core**: банки вопросов, десять типов вопросов, публикация, назначения, сессии с версионированным autosave (`expected_version` + `idempotency_key`), серверный дедлайн с grace-периодом и автозавершением worker'ом, запрет изменений после submit.
- **Прокторинг**: приём событий с монотонными sequence, серьёзность по типу события на сервере, группировка в инциденты, объяснимый Risk Engine, human review, evidence с SHA-256 в закрытом MinIO, выдача медиа через API короткоживущими токенами, retention с legal hold.
- **Realtime**: WebSocket-каналы разделены — студент получает служебные сообщения, проверяющий — риск и инциденты.
- **Frontend**: студенческий поток (назначения → согласие → проверка оборудования → проверка личности → экзамен → сдача), офлайн-очередь ответов в IndexedDB, outbox событий, зашифрованная очередь evidence, мониторинг для проктора, i18n RU/KK/EN.
- **Клиентский AI** (ADR-001): MediaPipe Tasks Vision в Web Worker — детекция лиц и предметов, RMS-VAD по микрофону; модели и WASM отдаются с origin приложения.
- **Эксплуатация**: TLS 1.2/1.3 + HTTP/2 + HSTS в шлюзе, доверие `X-Forwarded-For` только адресу шлюза, минимальные привилегии (DML-учётка MySQL, учётка MinIO на один бакет, root только у одноразовых заданий), healthcheck каждого сервиса (worker — по heartbeat-файлу), лимиты памяти/CPU/PID, JSON-логи с correlation_id без PII и query string, JSON-ответ 500 с correlation_id, метрики Prometheus ТЗ §25 на внутреннем порту, 6 дашбордов Grafana и алерты, зашифрованные бэкапы с PITR, закреплённые по digest образы и хэши Python-зависимостей.

## Проверки

```bash
# backend (зависимости закреплены по хэшам: apps/api/requirements-dev.lock)
uv pip install --python .venv/bin/python --require-hashes -r apps/api/requirements-dev.lock && uv pip install --python .venv/bin/python --no-deps -e apps/api
.venv/bin/ruff check apps/api && .venv/bin/ruff format --check apps/api
.venv/bin/python -m pytest -q                                   # SQLite
TEST_DATABASE_URL=mysql+asyncmy://root:<pw>@127.0.0.1:3306/proctoring_test .venv/bin/python -m pytest -q   # MySQL 8.4

# frontend (Node.js 22.12+; Node.js 18 is not supported)
cd apps/web && npm ci && npm run lint && npm run typecheck && npm test && npm run build

# нагрузочный тест (тестовый стек, данные — tests/load/seed.py)
SSL_CERT_FILE=infra/tls/certs/ca.crt k6 run -e PROFILE=pilot tests/load/k6-proctoring.js

# E2E (Playwright, tests/e2e/README.md)
```

Зависимости API после изменения `apps/api/pyproject.toml` перезакрепляются командами из заголовков `apps/api/requirements*.lock` (`uv pip compile … --generate-hashes`).

## Структура

- `apps/web` — React/TypeScript интерфейс и конфигурация шлюза nginx (`nginx.conf`, `nginx/`).
- `apps/web/src/design` — дизайн-система «Өрнек» (токены, шрифт, иконки, орнамент, компоненты; docs/design/README.md), галерея — `apps/web/design.html` на dev-сервере.
- `apps/api` — FastAPI backend, Alembic-миграции, фоновый worker `app.maintenance`.
- `infra/docker` — Compose (`compose.yml`, `compose.ha.yml`, `compose.offline.yml`), сборка MinIO/mc/backup-tools из исходников, init-скрипт MySQL.
- `infra/tls` — локальный CA и серверный сертификат, deploy-hook certbot.
- `infra/backup` — шифрованные бэкапы, restore, PITR, сверка объектов с БД.
- `infra/monitoring` — Prometheus (правила алертов), Alertmanager, Grafana (provisioning, дашборды).
- `infra/release`, `infra/scripts` — комплект поставки для закрытого контура, генерация `.env`.
- `docs/api` — контракты, `docs/adr` — архитектурные решения, `docs/operations` — runbook'и (deployment, tls, backup-restore, monitoring, scaling).
- `tests/load` — k6-сценарии и засев тестовых данных, `tests/e2e` — Playwright.

Kubernetes/Helm, Loki (описан способ отправки JSON-логов), Celery-воркеры и пакеты `packages/*` из целевой структуры ТЗ ещё не добавлены; фоновые задачи сейчас выполняет `app.maintenance`.
