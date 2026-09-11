# Backup / PITR / restore test (ТЗ §26, §28, §31)

| Цель | Значение | Как обеспечивается |
|---|---|---|
| RPO | ≤ 15 мин | MySQL binlog (ROW, GTID) копируется каждые 15 мин (`BACKUP_MODE=binlog`); полный дамп — ежедневно |
| RTO | ≤ 2 ч | `restore.sh` (дамп + binlog до точки времени) + `mc mirror` MinIO; прогон отрабатывается `restore-test.sh` |
| Restore test | еженедельно | `restore-test.sh`: временный MySQL 8.4 → восстановление → проверка таблиц → удаление |

## Скрипты

- `backup.sh` — `mysqldump --single-transaction --set-gtid-purged=ON --source-data=2` (согласованный снимок InnoDB без блокировок), `FLUSH BINARY LOGS` + копирование binlog, `mc mirror` bucket'ов `evidence/exports/avatars` в `MINIO_MIRROR_TARGET` (локальный каталог или alias другого MinIO/S3 — **отдельный fault domain**, ТЗ §26). Ротация: полные дампы `FULL_RETENTION_DAYS=14`, binlog `BINLOG_RETENTION_DAYS=7` (= `binlog_expire_logs_seconds=604800` в compose).
- `restore.sh --dump <file> [--until "YYYY-MM-DD HH:MM:SS"] [--minio]` — PITR: импорт дампа (`sql_log_bin=0`), затем `mysqlbinlog --exclude-gtids=<gtid_executed> --stop-datetime=<until>` по всем сохранённым binlog. GTID гарантирует, что транзакции, уже вошедшие в дамп, не применяются повторно.
- `restore-test.sh [dump]` — автоматический restore test; печатает `RESTORE TEST OK tables=N` или `RESTORE TEST FAILED`. Порог `MIN_TABLES` и список `REQUIRED_TABLES` настраиваются.

## Cron на хосте пилота

```
*/15 * * * * BACKUP_MODE=binlog /opt/proctoring/infra/docker/backup/backup.sh >> /var/log/proctoring-backup.log 2>&1
30 1  * * * BACKUP_MODE=full   /opt/proctoring/infra/docker/backup/backup.sh >> /var/log/proctoring-backup.log 2>&1
0 3   * * 0 /opt/proctoring/infra/docker/backup/restore-test.sh >> /var/log/proctoring-restore-test.log 2>&1
```

Каталог `infra/docker/volumes/backups` должен лежать на другом диске/томе (или синхронизироваться в offsite: `MINIO_MIRROR_TARGET=offsite MC_HOST_offsite=https://KEY:SECRET@backup-minio`). В Kubernetes те же скрипты запускает `CronJob` из Helm-чарта (`cronjob-backup.yaml`).

## MinIO

- Versioning включён для `evidence` и `exports` (`minio-init.sh`), lifecycle: `temp` 1 день, `exports` 30 дней, noncurrent-версии evidence 30 дней; retention самих evidence управляет `worker.tasks.retention` по policy экзамена.
- Object Lock/WORM (ТЗ §21, опционально): создать bucket с `mc mb --with-lock` и `mc retention set --default COMPLIANCE 90d local/evidence` — включается по решению юр. службы.
- Production: site replication MinIO (`mc admin replicate add`) в другой fault domain вместо `mc mirror`.
