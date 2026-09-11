# Развёртывание и эксплуатация (ТЗ §6, §24, §26, §28, §31)

Документ для DevOps/SRE. Пилот — Docker Compose на одном хосте; production — Kubernetes (Helm) с профилями Pilot/Medium/Large; on-premise — Ansible + Compose. Все манифесты — в `infra/`.

## 1. Пилот (Docker Compose)

Требования: Docker Engine 24+ с Compose v2, 4 CPU / 8 ГБ ОЗУ / 60 ГБ диска (эта конфигурация), Linux.

```bash
cp .env.example .env            # заменить все change-me / JWT_SECRET (≥ 32 байт)
make up                         # сборка образов api/worker/web и запуск core-стека
make ps                         # все контейнеры healthy
make up-monitoring              # профиль monitoring: Prometheus/Grafana/Loki/Promtail/экспортеры (по желанию)
make models-sync                # копирование ONNX/MediaPipe моделей client-ai в volume `models` (/models/)
```

`api` при старте сам выполняет `alembic upgrade head` и `python -m app.bootstrap` (entrypoint.sh; отключается `RUN_MIGRATIONS=false`/`RUN_BOOTSTRAP=false`). Повторно: `make migrate`, `make seed` (demo-данные при `SEED_DEMO_DATA=true`: `admin@example.edu` с MFA, `teacher@…`, `proctor@…`, `student@…`, пароль `Demo-Pass-123!`).

Сервисы и порты хоста (из `.env`; нестандартные — 3000/3030/3306/8000/9000/9001/9090 заняты другими проектами):

| Сервис | Образ | Порт хоста | Назначение |
|---|---|---|---|
| gateway | nginx:1.27-alpine | `GATEWAY_HTTPS_PORT=8088` (TLS), `GATEWAY_HTTP_PORT=8080` | единственная публичная точка: `/` → web, `/api/` → api, `/api/v1/ws/` → WS upgrade, `/models/` → volume, `/metrics` закрыт |
| web | apps/web/Dockerfile (node:18 → nginx:1.27) | — | статика SPA |
| api | apps/api/Dockerfile | `127.0.0.1:API_PORT=8010` (dev) | FastAPI, `/api/v1/health`, `/api/v1/ready`, `/metrics` |
| worker | apps/worker/Dockerfile | — | Celery worker + beat, очереди `celery,media,sync,notifications,risk` |
| mysql | mysql:8.4 | `127.0.0.1:MYSQL_PORT=3307` (dev) | utf8mb4, binlog ROW + GTID, expire 7 дн |
| redis | redis:7.4-alpine | `127.0.0.1:REDIS_PORT=6380` (dev) | AOF, broker/pub-sub/rate-limit |
| minio, minio-init | minio/minio:RELEASE.2025-04-22…, minio/mc | `127.0.0.1:MINIO_PORT=9010`, `MINIO_CONSOLE_PORT=9011` (dev) | bucket'ы evidence/exports/temp/avatars, versioning, lifecycle |
| prometheus (monitoring) | prom/prometheus:v2.51.0 | `127.0.0.1:PROMETHEUS_PORT=9091` | scrape api/mysql/redis/minio/node, `alerts.yml` |
| grafana (monitoring) | grafana/grafana:10.4.0 | `GRAFANA_PORT=3031` | 6 дашбордов (exams, api, realtime, storage, ai-quality, incidents) |
| loki, promtail (monitoring) | grafana/loki:2.9.8, promtail:2.9.8 | `127.0.0.1:LOKI_PORT=3100` | docker logs → Loki, correlation_id |
| mysqld/redis/node exporters (monitoring) | v0.15.1 / v1.62.0 / v1.8.2 | — | метрики data tier и узла |
| mailhog (dev) | mailhog/mailhog:v1.0.1 | `127.0.0.1:MAILHOG_PORT=8026` | SMTP-заглушка (`SMTP_HOST=mailhog`) |

Проверка: `curl -sk https://localhost:8088/api/v1/ready` → `{"status":"ok","database":true,"redis":true}`; `curl -skI https://localhost:8088/metrics` → 404; Grafana `http://localhost:3031` (admin / `GRAFANA_ADMIN_PASSWORD`). Логи: `make logs`. Остановка: `make down` (тома сохраняются; `docker compose … down -v` удаляет данные).

TLS на пилоте: `infra/docker/nginx/tls.conf.example` + сертификаты в `infra/docker/nginx/certs`, раскомментировать volume/порт 443 в `compose.yml`, `COOKIE_SECURE=true`, `CORS_ORIGINS`/`FRONTEND_URL` на https.

Vite dev-сервер: `npm run dev --workspace apps/web` (5173 внутри контейнера / `WEB_DEV_PORT=5174` на хосте) проксирует `/api` на `localhost:8010`.

## 2. Production (Kubernetes, Helm)

Чарт `infra/helm/proctoring` (`helm lint` для всех профилей — в CI).

1. **Образы**: только версионные теги/digest из CI (`ghcr.io/<org>/<repo>/{api,worker,web}`); `global.tag=latest` отклоняется шаблоном. CD (`.github/workflows/cd.yml`) передаёт `global.digest.*`.
2. **Секреты** (ТЗ §22): `kubectl create secret generic proctoring-secrets --from-env-file=.env.production` (ключи `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `JWT_SECRET`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MYSQL_ROOT_PASSWORD`, `SMTP_*`) либо `secrets.externalSecrets.enabled=true` (Vault через External Secrets Operator).
3. **Data tier**: `infra/terraform` (bitnami MySQL 8.4 с binlog/GTID, Redis Sentinel, distributed MinIO) или managed-сервисы; endpoints — в `config.*`.
4. **Ingress/TLS**: ingress-nginx + cert-manager (`ingress.tls.secretName`), аннотации для WS (`proxy-read-timeout 3600`, cookie affinity), `proxy-body-size 200m`, `/metrics` закрыт server-snippet'ом. MinIO снаружи только через отдельный ingress `s3.<domain>` для presigned URL.
5. **Установка**:
   ```bash
   helm upgrade --install proctoring infra/helm/proctoring -n proctoring --create-namespace \
     -f infra/helm/proctoring/values-medium.yaml \
     --set global.tag=1.2.0 --set global.digest.api=sha256:… --set global.digest.worker=sha256:… --set global.digest.web=sha256:… \
     --set ingress.host=exam.example.edu --atomic --wait --timeout 15m
   ```
   Pre-upgrade Job `proctoring-migrate` выполняет `alembic upgrade head` один раз; pod'ы api стартуют с `RUN_MIGRATIONS=false`.
6. **Профили ТЗ §24**: `values.yaml` — Pilot (2 api, 1 worker); `values-medium.yaml` — 3–6 api (HPA), 2 worker + отдельный beat, Redis HA, MySQL replica, distributed MinIO; `values-large.yaml` — 6–24 api, выделенный **api-ws** realtime-tier (6–30 реплик, `/api/v1/ws/` → api-ws), пулы worker по очередям (media/risk/sync), topology spread, DB partitioning.
7. **Мониторинг**: `serviceMonitor.enabled=true` (kube-prometheus-stack), правила из `infra/monitoring/prometheus/alerts.yml` импортируются как PrometheusRule, дашборды — ConfigMap из `infra/monitoring/grafana/dashboards`.
8. **NetworkPolicy**: трафик только ingress → api/web, monitoring → /metrics, api/worker → mysql/redis/minio, egress 443/587 наружу.

## 3. Rolling / blue-green без разрыва экзаменов (ТЗ §26)

- Deployment: `maxUnavailable: 0`, `maxSurge: 1`, readiness `/api/v1/ready`, liveness `/api/v1/health`, startupProbe; `preStop: sleep 15` (api) / 20 (api-ws) — pod уходит из endpoints до SIGTERM; `terminationGracePeriodSeconds` 90 / 300 (api-ws до 600); uvicorn `--timeout-graceful-shutdown` дорабатывает запросы.
- WebSocket: при закрытии соединения клиент переподключается (сессия → `TEMP_OFFLINE` → `IN_PROGRESS`, ответы из IndexedDB-очереди досылаются, ТЗ §23); fan-out между репликами — Redis Pub/Sub, поэтому новая реплика сразу получает события. Cookie-affinity на ingress держит клиента на одной реплике между запросами.
- PDB `minAvailable` (api 1/2/4 по профилям), HPA `scaleDown.stabilizationWindowSeconds=600` — реплики не схлопываются во время экзамена.
- Worker: `acks_late=true`, warm shutdown, grace 300 с — задачи не теряются.
- Миграции: только обратно совместимые (expand → deploy → contract), проверены `migration-test` в CI и на staging (ТЗ §31).
- Blue-green (крупные релизы): второй release `proctoring-green` с тем же Secret и data tier, переключение Ingress (`ingress.enabled=false` у blue) в окно без экзаменов; откат — переключение обратно. Для обычных релизов достаточно rolling + `helm rollback`.
- Окно деплоя: расписание экзаменов из админки; `active_exam_sessions` в Grafana должен быть ≈ 0 для рискованных изменений (схема БД, Redis).

## 4. Backup / PITR / restore test (ТЗ §26, §28)

| Что | Как | Периодичность |
|---|---|---|
| MySQL full | `mysqldump --single-transaction --set-gtid-purged=ON` (`infra/docker/backup/backup.sh`, K8s CronJob `backup-full`) | ежедневно 01:30 |
| MySQL binlog | `FLUSH BINARY LOGS` + копия (`BACKUP_MODE=binlog`) / `mysqlbinlog --read-from-remote-server --raw` | каждые 15 мин → **RPO ≤ 15 мин** |
| MinIO | `mc mirror` evidence/exports/avatars в отдельный fault domain (`MINIO_MIRROR_TARGET`/`backup.offsiteTarget`), в production — site replication | с полным бэкапом / непрерывно |
| Restore test | `restore-test.sh` (временный MySQL 8.4 → restore → проверка ≥ 20 таблиц и ключевых таблиц) / CronJob `backup-restore-test` | еженедельно (вс 03:00), результат `RESTORE TEST OK` |

Восстановление на момент времени: `bash infra/docker/backup/restore.sh --dump …/full/proctoring-<stamp>.sql.gz --until "2026-09-09 10:15:00" --minio`. Подробности — `infra/docker/backup/README.md`.

## 5. DR (RPO ≤ 15 мин, RTO ≤ 2 ч)

1. Объявление инцидента, заморозка деплоев, уведомление проктор-службы (активные экзамены переводятся в `TEMP_OFFLINE`, дедлайны продлеваются политикой).
2. Поднять инфраструктуру в резервном контуре: Terraform (`terraform apply -var environment=production`) или Ansible на резервном хосте; секреты — из Vault/vault.yml.
3. MySQL: `restore.sh --dump <последний full> --until <момент до сбоя>` (binlog из offsite) — ≈ 20–40 мин на 50 ГБ.
4. MinIO: `mc mirror offsite/evidence dst/evidence` (или переключение на реплику site replication).
5. Redis не восстанавливается (очереди/pub-sub эфемерны; rate-limit сбрасывается); worker переигрывает `verify_pending_uploads`, `offline_watchdog`.
6. Деплой приложения тем же digest (`cd.yml` → `workflow_dispatch` с версией), `alembic current == head`, `/api/v1/ready`, smoke k6 `PROFILE=smoke`.
7. Переключение DNS/Ingress, проверка Grafana (`active_exam_sessions`, `http_5xx_rate`), снятие заморозки, post-mortem.
Хронометраж репетиции DR фиксируется в runbook; целевой RTO 2 ч (ТЗ §28).

## 6. On-premise (ТЗ §22)

`infra/ansible/site.yml`: Docker + Compose, код по тегу, `.env` из Ansible Vault, systemd `proctoring.service`, cron бэкапов, UFW (только 22/80/443; MySQL/Redis/MinIO/Grafana на 127.0.0.1). Все данные (БД, evidence, логи, метрики) остаются в инфраструктуре заказчика; внешние вызовы — только SSO/LMS/SMTP по allow-list. Kubernetes on-premise — тот же Helm-чарт + Terraform с локальными StorageClass.

## 7. Чек-лист готовности production (ТЗ §31)

- [ ] Нет открытых critical/high дефектов и уязвимостей (CI `security`, trivy image, pentest — `tests/security/pentest-scope.md`).
- [ ] Миграции проверены на production-like staging (`migration-test` + деплой в staging через `cd.yml`).
- [ ] Restore MySQL и MinIO протестирован (`RESTORE TEST OK` за последнюю неделю, отчёт в runbook).
- [ ] Load test целевого профиля завершён успешно (`tests/load/k6`, thresholds выполнены, `answers_rejected=0`).
- [ ] Monitoring, alerts, logs, runbooks: Grafana 6 дашбордов, alerts.yml подключён к Alertmanager, Loki собирает api/worker/gateway, on-call определён.
- [ ] Security review/pentest выполнен, `headers-check.sh` и DAST без FAIL.
- [ ] Retention, privacy notice, роли и апелляции утверждены (настройки policy в админке, `EVIDENCE_RETENTION_DAYS_DEFAULT`).
- [ ] Client AI fallback без WebGPU протестирован (ai-quality dashboard, `client_ai_fallback_rate`).
- [ ] AI model versions и policy versions зафиксированы (model cards, `/models/<name>/<version>`, immutable cache).
- [ ] Руководства администратора/преподавателя/проктора/студента подготовлены (`docs/manuals`).
- [ ] Секреты ротированы (JWT, MinIO, MySQL, Grafana), `latest` нигде не используется, образы по digest, SBOM приложен к релизу.
