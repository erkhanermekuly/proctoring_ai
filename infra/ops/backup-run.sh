#!/usr/bin/env bash
# Run as the deployment owner; no credentials in argv or cron.
set -euo pipefail
umask 077
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$repo"
set -a
source "${OPS_ENV_FILE:-$repo/.env.ops.local}"
set +a
export BACKUP_METRICS_DIR="$repo/.ops/metrics"
export BACKUP_AGE_RECIPIENT="$(cat "$repo/.ops/secrets/backup-recipient")"
mkdir -p "$BACKUP_METRICS_DIR" "$repo/.ops/results"
exec 8>"$repo/.ops/backup-run.lock"
flock -n 8 || exit 0
available=$(df -PB1 "$BACKUP_ROOT" | awk 'NR==2 {print $4}')
if (( available < ${BACKUP_MIN_FREE_GIB:-5} * 1073741824 )); then
  echo 'Backup refused: insufficient free space' >&2
  printf 'proctoring_backup_disk_guard_failure_timestamp_seconds %s\n' "$(date +%s)" > "$BACKUP_METRICS_DIR/backup_guard.prom.tmp"
  chmod 644 "$BACKUP_METRICS_DIR/backup_guard.prom.tmp"
  mv "$BACKUP_METRICS_DIR/backup_guard.prom.tmp" "$BACKUP_METRICS_DIR/backup_guard.prom"
  exit 1
fi
infra/backup/backup.sh "$BACKUP_ROOT"
python3 infra/ops/offsite-sync.py
