#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Регулярный restore test (ТЗ §26, §31): поднимает временный MySQL 8.4, восстанавливает последний
# полный дамп (+ binlog PITR), проверяет число таблиц и наличие ключевых таблиц, удаляет контейнер.
# Запуск: bash infra/docker/backup/restore-test.sh [путь к дампу]   (cron: еженедельно, вс 03:00)
# Результат: exit 0 + строка "RESTORE TEST OK tables=<n> duration=<s>s" (для алерта по логу/CI).
# ---------------------------------------------------------------------------
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT_DIR/.env}"
[ -f "$ENV_FILE" ] && set -a && . "$ENV_FILE" && set +a
BACKUP_DIR="${BACKUP_DIR:-$ROOT_DIR/infra/docker/volumes/backups}"
DUMP="${1:-$(ls -t "$BACKUP_DIR"/full/*.sql.gz 2>/dev/null | head -n1 || true)}"
MIN_TABLES="${MIN_TABLES:-20}"
REQUIRED_TABLES="${REQUIRED_TABLES:-users exam_sessions exams incidents audit_log alembic_version}"
TMP_NAME="proctoring-restore-test-$$"
TMP_PW="restore-test-$RANDOM"
START=$(date +%s)
[ -n "$DUMP" ] && [ -f "$DUMP" ] || { echo "RESTORE TEST FAILED: dump not found ($BACKUP_DIR/full)"; exit 1; }

cleanup() { docker rm -f "$TMP_NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "[restore-test] временный MySQL $TMP_NAME"
docker run -d --name "$TMP_NAME" -e MYSQL_ROOT_PASSWORD="$TMP_PW" -e MYSQL_DATABASE="${MYSQL_DATABASE:-proctoring}" \
  mysql:8.4 --gtid-mode=ON --enforce-gtid-consistency=ON --log-bin=mysql-bin --server-id=99 >/dev/null
for i in $(seq 1 60); do
  docker exec "$TMP_NAME" mysqladmin ping -uroot -p"$TMP_PW" --silent >/dev/null 2>&1 && break
  sleep 2
done
docker exec "$TMP_NAME" mysqladmin ping -uroot -p"$TMP_PW" --silent >/dev/null 2>&1 || { echo "RESTORE TEST FAILED: mysql not ready"; exit 1; }

MYSQL_CONTAINER="$TMP_NAME" BACKUP_DIR="$BACKUP_DIR" bash "$ROOT_DIR/infra/docker/backup/restore.sh" \
  --dump "$DUMP" --target-container "$TMP_NAME" --root-password "$TMP_PW"

TABLES=$(docker exec -i "$TMP_NAME" mysql -uroot -p"$TMP_PW" -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${MYSQL_DATABASE:-proctoring}'")
echo "[restore-test] таблиц восстановлено: $TABLES (минимум $MIN_TABLES)"
[ "$TABLES" -ge "$MIN_TABLES" ] || { echo "RESTORE TEST FAILED: tables=$TABLES < $MIN_TABLES"; exit 1; }
for t in $REQUIRED_TABLES; do
  n=$(docker exec -i "$TMP_NAME" mysql -uroot -p"$TMP_PW" -N -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='${MYSQL_DATABASE:-proctoring}' AND table_name='$t'")
  [ "$n" = "1" ] || { echo "RESTORE TEST FAILED: missing table $t"; exit 1; }
done
HEAD=$(docker exec -i "$TMP_NAME" mysql -uroot -p"$TMP_PW" -N -e "SELECT version_num FROM ${MYSQL_DATABASE:-proctoring}.alembic_version" 2>/dev/null || echo "n/a")
echo "RESTORE TEST OK tables=$TABLES alembic=$HEAD duration=$(( $(date +%s) - START ))s dump=$(basename "$DUMP")"
