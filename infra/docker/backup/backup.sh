#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Резервное копирование пилота (ТЗ §26, §28: RPO ≤ 15 мин через binlog, restore test — restore-test.sh).
#   1. mysqldump --single-transaction --set-gtid-purged=ON  → full dump (ежедневно)
#   2. FLUSH BINARY LOGS + копия binlog-файлов               → PITR (каждые 15 мин по cron)
#   3. mc mirror MinIO buckets → отдельный fault domain (локальный каталог / другой MinIO / S3)
#   4. Ротация: FULL_RETENTION_DAYS (по умолчанию 14), binlog — 7 дней (совпадает с binlog_expire_logs_seconds)
# Запуск: make backup   |  BACKUP_MODE=binlog bash infra/docker/backup/backup.sh   (только binlog)
# Cron (хост):  */15 * * * * BACKUP_MODE=binlog /opt/proctoring/infra/docker/backup/backup.sh
#               30 1 * * *   BACKUP_MODE=full   /opt/proctoring/infra/docker/backup/backup.sh
# ---------------------------------------------------------------------------
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env}"
[ -f "$ENV_FILE" ] && set -a && . "$ENV_FILE" && set +a

COMPOSE="${COMPOSE:-docker compose --env-file $ENV_FILE -f $ROOT_DIR/infra/docker/compose.yml}"
BACKUP_DIR="${BACKUP_DIR:-$ROOT_DIR/infra/docker/volumes/backups}"
BACKUP_MODE="${BACKUP_MODE:-full}"            # full | binlog | minio
FULL_RETENTION_DAYS="${FULL_RETENTION_DAYS:-14}"
BINLOG_RETENTION_DAYS="${BINLOG_RETENTION_DAYS:-7}"
MINIO_MIRROR_TARGET="${MINIO_MIRROR_TARGET:-$BACKUP_DIR/minio}"   # каталог или alias другого MinIO/S3 (offsite/evidence)
MYSQL_CONTAINER="${MYSQL_CONTAINER:-proctoring-mysql}"
MINIO_CONTAINER="${MINIO_CONTAINER:-proctoring-minio}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
LOG_PREFIX="[backup $STAMP]"

mkdir -p "$BACKUP_DIR/full" "$BACKUP_DIR/binlog" "$BACKUP_DIR/minio"
log() { echo "$LOG_PREFIX $*"; }

mysql_exec() { docker exec -i "$MYSQL_CONTAINER" mysql -uroot -p"$MYSQL_ROOT_PASSWORD" --batch --skip-column-names -e "$1"; }

backup_full() {
  local out="$BACKUP_DIR/full/proctoring-$STAMP.sql.gz"
  log "mysqldump → $out"
  docker exec -i "$MYSQL_CONTAINER" mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" \
      --single-transaction --quick --routines --triggers --events \
      --set-gtid-purged=ON --source-data=2 --hex-blob --default-character-set=utf8mb4 \
      --databases "$MYSQL_DATABASE" | gzip -6 > "$out"
  sha256sum "$out" > "$out.sha256"
  # Позиция binlog/GTID на момент дампа — точка отсчёта PITR
  mysql_exec "SHOW BINARY LOG STATUS\G" > "$BACKUP_DIR/full/proctoring-$STAMP.position.txt" 2>/dev/null || \
  mysql_exec "SHOW MASTER STATUS\G" > "$BACKUP_DIR/full/proctoring-$STAMP.position.txt"
  log "full dump size: $(du -h "$out" | cut -f1)"
  find "$BACKUP_DIR/full" -type f -mtime +"$FULL_RETENTION_DAYS" -print -delete | sed "s/^/$LOG_PREFIX rotate: /" || true
}

backup_binlog() {
  log "FLUSH BINARY LOGS + копия binlog"
  mysql_exec "FLUSH BINARY LOGS;"
  local files
  files=$(mysql_exec "SHOW BINARY LOGS;" | awk '{print $1}')
  for f in $files; do
    if [ ! -f "$BACKUP_DIR/binlog/$f" ]; then
      docker cp "$MYSQL_CONTAINER:/var/lib/mysql/$f" "$BACKUP_DIR/binlog/$f" 2>/dev/null || true
    fi
  done
  # последний (активный) файл копируем всегда — он мог дописаться
  local last; last=$(echo "$files" | tail -n1)
  docker cp "$MYSQL_CONTAINER:/var/lib/mysql/$last" "$BACKUP_DIR/binlog/$last" 2>/dev/null || true
  mysql_exec "SELECT @@global.gtid_executed;" > "$BACKUP_DIR/binlog/gtid_executed-$STAMP.txt"
  find "$BACKUP_DIR/binlog" -type f -mtime +"$BINLOG_RETENTION_DAYS" -print -delete | sed "s/^/$LOG_PREFIX rotate: /" || true
  log "binlog files: $(ls "$BACKUP_DIR/binlog" | grep -c '^mysql-bin' || true)"
}

backup_minio() {
  log "mc mirror MinIO → $MINIO_MIRROR_TARGET"
  local buckets="${MINIO_BUCKET_EVIDENCE:-evidence} ${MINIO_BUCKET_EXPORTS:-exports} ${MINIO_BUCKET_AVATARS:-avatars}"
  if [[ "$MINIO_MIRROR_TARGET" == /* ]]; then
    mkdir -p "$MINIO_MIRROR_TARGET"
    for b in $buckets; do
      # mc внутри контейнера minio; каталог хоста монтируем во временный контейнер mc
      docker run --rm --network "$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$MINIO_CONTAINER")" \
        -v "$MINIO_MIRROR_TARGET:/backup" \
        -e MC_HOST_src="http://${MINIO_ACCESS_KEY}:${MINIO_SECRET_KEY}@minio:9000" \
        minio/mc:RELEASE.2025-04-16T18-13-26Z mirror --overwrite --preserve "src/$b" "/backup/$b"
    done
  else
    # alias offsite (другой MinIO/S3 в отдельном fault domain): MC_HOST_offsite=https://KEY:SECRET@host
    for b in $buckets; do
      docker run --rm --network "$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$MINIO_CONTAINER")" \
        -e MC_HOST_src="http://${MINIO_ACCESS_KEY}:${MINIO_SECRET_KEY}@minio:9000" \
        -e MC_HOST_offsite="${MC_HOST_offsite:?set MC_HOST_offsite=https://KEY:SECRET@host}" \
        minio/mc:RELEASE.2025-04-16T18-13-26Z mirror --overwrite --preserve "src/$b" "$MINIO_MIRROR_TARGET/$b"
    done
  fi
}

case "$BACKUP_MODE" in
  full)   backup_full; backup_binlog; backup_minio ;;
  binlog) backup_binlog ;;
  minio)  backup_minio ;;
  *) echo "unknown BACKUP_MODE=$BACKUP_MODE (full|binlog|minio)" >&2; exit 2 ;;
esac
log "done"
