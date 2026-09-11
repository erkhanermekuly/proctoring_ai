# Backup, restore и DR

Требования: MySQL backup + binlog/PITR, регулярный restore test, MinIO replication/backup в отдельный fault domain (ТЗ §26); RPO ≤ 15 мин, RTO ≤ 2 ч (ТЗ §28).

## Схема
- **MySQL**: ежедневный `mysqldump --single-transaction --set-gtid-purged=ON` + копирование binlog каждые 15 минут (`binlog_expire_logs_seconds=604800`, GTID). Восстановление до точки времени: дамп + `mysqlbinlog --stop-datetime`.
- **MinIO**: versioning на bucket'ах, `mc mirror --watch` в отдельный MinIO/S3 в другом fault domain; при Object Lock (WORM) для юридически значимых evidence — режим COMPLIANCE.
- **Конфигурация/секреты**: Helm values и secrets — в системе управления секретами (Vault); `.env` пилота — вне репозитория.

## Скрипты
- `infra/docker/backup/backup.sh` — полный бэкап MySQL + binlog + MinIO, ротация.
- `infra/docker/backup/restore.sh [--until "YYYY-MM-DD HH:MM:SS"]` — восстановление MySQL (PITR) и MinIO.
- `infra/docker/backup/restore-test.sh` — восстановление в временный контейнер и проверка количества таблиц/ключевых записей; запускать регулярно (CronJob `backup` в Helm — `restore-test` еженедельно).

## Процедура DR
1. Объявить инцидент, зафиксировать время потери (T0).
2. Развернуть инфраструктуру из IaC (Helm/Terraform/Ansible) в резервном контуре.
3. Восстановить MySQL из последнего полного бэкапа + binlog до T0 (RPO ≤ 15 мин).
4. Восстановить MinIO из реплики (`mc mirror` обратно) или подключить реплику как primary.
5. Применить `alembic upgrade head` (должно быть no-op), запустить API/worker, проверить `/api/v1/ready`, Grafana.
6. Уведомить прокторов и студентов; активные на момент T0 сессии переходят в TEMP_OFFLINE и синхронизируют ответы после reconnect (ТЗ §23).
7. Postmortem: причины, восстановленный объём, соответствие RPO/RTO.
