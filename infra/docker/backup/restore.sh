#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Восстановление MySQL (полный дамп + PITR по binlog до момента времени) и MinIO (ТЗ §26, §28).
# Использование:
#   restore.sh --dump infra/docker/volumes/backups/full/proctoring-<stamp>.sql.gz \
#              [--until "2026-09-09 10:15:00"] [--target-container proctoring-mysql] [--minio]
# Точка времени --until — UTC. Без --until применяются все binlog после дампа (до конца).
# Дамп сделан с --set-gtid-purged=ON → сервер после импорта знает GTID-set дампа, а mysqlbinlog
# по GTID пропускает уже применённые транзакции (без дублей).
# ---------------------------------------------------------------------------
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env}"
[ -f "$ENV_FILE" ] && set -a && . "$ENV_FILE" && set +a
BACKUP_DIR="${BACKUP_DIR:-$ROOT_DIR/infra/docker/volumes/backups}"
TARGET="${MYSQL_CONTAINER:-proctoring-mysql}"
DUMP=""; UNTIL=""; DO_MINIO=0; ROOT_PW="${MYSQL_ROOT_PASSWORD:-}"

while [ $# -gt 0 ]; do
  case "$1" in
    --dump) DUMP="$2"; shift 2 ;;
    --until) UNTIL="$2"; shift 2 ;;
    --target-container) TARGET="$2"; shift 2 ;;
    --root-password) ROOT_PW="$2"; shift 2 ;;
    --minio) DO_MINIO=1; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown arg $1" >&2; exit 2 ;;
  esac
done
[ -n "$DUMP" ] || { echo "--dump required" >&2; exit 2; }
[ -f "$DUMP" ] || { echo "dump not found: $DUMP" >&2; exit 2; }

log() { echo "[restore] $*"; }
mysql_root() { docker exec -i "$TARGET" mysql -uroot -p"$ROOT_PW" "$@"; }

log "проверка контрольной суммы"
[ -f "$DUMP.sha256" ] && (cd "$(dirname "$DUMP")" && sha256sum -c "$(basename "$DUMP").sha256")

log "1/3 импорт полного дампа $DUMP в $TARGET"
mysql_root -e "SET GLOBAL super_read_only=0; RESET BINARY LOGS AND GTIDS;" 2>/dev/null || mysql_root -e "RESET MASTER;"
gunzip -c "$DUMP" | mysql_root --init-command="SET SESSION sql_log_bin=0"

log "2/3 PITR: применение binlog после дампа${UNTIL:+ до $UNTIL}"
BINLOGS=$(ls "$BACKUP_DIR"/binlog/mysql-bin.* 2>/dev/null | sort -V || true)
if [ -n "$BINLOGS" ]; then
  # Копируем binlog в контейнер и применяем с фильтром по GTID (пропуск уже выполненных транзакций)
  docker exec "$TARGET" mkdir -p /tmp/pitr
  for f in $BINLOGS; do docker cp "$f" "$TARGET:/tmp/pitr/"; done
  STOP_ARG=""; [ -n "$UNTIL" ] && STOP_ARG="--stop-datetime=\"$UNTIL\""
  docker exec -i "$TARGET" sh -c "mysqlbinlog --skip-gtids=false --exclude-gtids=\"\$(mysql -uroot -p'$ROOT_PW' -N -e 'SELECT @@global.gtid_executed')\" $STOP_ARG /tmp/pitr/mysql-bin.* | mysql -uroot -p'$ROOT_PW'"
  docker exec "$TARGET" rm -rf /tmp/pitr
else
  log "binlog-файлы не найдены в $BACKUP_DIR/binlog — восстановлен только полный дамп"
fi
mysql_root -e "SELECT COUNT(*) AS tables_restored FROM information_schema.tables WHERE table_schema='${MYSQL_DATABASE:-proctoring}';"

if [ "$DO_MINIO" = 1 ]; then
  log "3/3 MinIO: mc mirror из $BACKUP_DIR/minio → minio"
  NET="$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}}{{end}}' proctoring-minio)"
  for b in ${MINIO_BUCKET_EVIDENCE:-evidence} ${MINIO_BUCKET_EXPORTS:-exports} ${MINIO_BUCKET_AVATARS:-avatars}; do
    [ -d "$BACKUP_DIR/minio/$b" ] || continue
    docker run --rm --network "$NET" -v "$BACKUP_DIR/minio:/backup:ro" \
      -e MC_HOST_dst="http://${MINIO_ACCESS_KEY}:${MINIO_SECRET_KEY}@minio:9000" \
      minio/mc:RELEASE.2025-04-16T18-13-26Z mirror --overwrite --preserve "/backup/$b" "dst/$b"
  done
else
  log "3/3 MinIO пропущен (добавьте --minio)"
fi
log "готово. Проверьте: make migrate (alembic current == head), /api/v1/ready, выборочные сессии/evidence."
