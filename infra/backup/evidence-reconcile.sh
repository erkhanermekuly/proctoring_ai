#!/usr/bin/env bash
# Compare the private bucket with the database after a restore or a PITR replay.
#
#   infra/backup/evidence-reconcile.sh [--delete-orphans]
#
# - orphan objects: in the bucket, but no live database row references them (e.g. an identity
#   photo whose row was deleted by retention after the evidence snapshot). They are biometric or
#   exam data without a purpose: --delete-orphans removes them (ТЗ §21-22 retention).
# - missing objects: rows marked AVAILABLE (evidence, media) or live identity checks whose object
#   is absent (uploaded after the evidence snapshot = within the RPO window). Reported only.
# Environment: COMPOSE_PROJECT_NAME / COMPOSE_ENV_FILE / COMPOSE_FILE as in backup.sh.
set -euo pipefail
umask 077
# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

delete_orphans=0
case "${1:-}" in
  "") ;;
  --delete-orphans) delete_orphans=1 ;;
  *) die "Usage: $0 [--delete-orphans]" ;;
esac
for tool in awk comm sort; do require_tool "$tool"; done

setup_compose
load_mysql_credentials
load_minio_credentials src
require_running mysql
require_running minio
work=$(mktemp -d)
trap 'stop_tools; rm -rf "$work"' EXIT
# shellcheck disable=SC2034 # consumed by start_tools (lib/common.sh)
TOOLS_MOUNTS=()
start_tools "$work" -e MC_HOST_src

mysql_exec "SELECT object_key FROM \`$MYSQL_DB\`.identity_checks WHERE deleted_at IS NULL
  UNION ALL SELECT object_key FROM \`$MYSQL_DB\`.evidence_artifacts WHERE deleted_at IS NULL AND status <> 'DELETED'
  UNION ALL SELECT object_key FROM \`$MYSQL_DB\`.media_files WHERE deleted_at IS NULL AND status <> 'DELETED'
  UNION ALL SELECT object_key FROM \`$MYSQL_DB\`.face_references WHERE object_key IS NOT NULL AND status <> 'REVOKED'" \
  | LC_ALL=C sort -u > "$work/live"
mysql_exec "SELECT object_key FROM \`$MYSQL_DB\`.identity_checks WHERE deleted_at IS NULL
  UNION ALL SELECT object_key FROM \`$MYSQL_DB\`.evidence_artifacts WHERE deleted_at IS NULL AND status = 'AVAILABLE'
  UNION ALL SELECT object_key FROM \`$MYSQL_DB\`.media_files WHERE deleted_at IS NULL AND status = 'AVAILABLE'
  UNION ALL SELECT object_key FROM \`$MYSQL_DB\`.face_references WHERE object_key IS NOT NULL AND status = 'ACTIVE'" \
  | LC_ALL=C sort -u > "$work/expected"
tools_exec mc ls --recursive --json "src/$BUCKET" \
  | tools_exec jq -r 'select(.status == "success" and .type == "file") | .key' \
  | LC_ALL=C sort -u > "$work/bucket"

LC_ALL=C comm -23 "$work/bucket" "$work/live" > "$work/orphans"
LC_ALL=C comm -13 "$work/bucket" "$work/expected" > "$work/missing"
orphans=$(wc -l < "$work/orphans")
missing=$(wc -l < "$work/missing")
log "Reconcile '$PROJECT': bucket=$(wc -l < "$work/bucket") live_rows=$(wc -l < "$work/live") orphans=$orphans missing=$missing"
[ "$orphans" = 0 ] || sed -n '1,20s/^/  orphan: /p' "$work/orphans" >&2
[ "$missing" = 0 ] || sed -n '1,20s/^/  missing: /p' "$work/missing" >&2
if [ "$orphans" != 0 ] && [ "$delete_orphans" = 1 ]; then
  sed "s|^|src/$BUCKET/|" "$work/orphans" | tools_exec mc rm --force --stdin >/dev/null
  log "Deleted $orphans orphan object(s)"
elif [ "$orphans" != 0 ]; then
  log "Orphans kept (report only); rerun with --delete-orphans to remove them"
fi
[ "$missing" = 0 ]
