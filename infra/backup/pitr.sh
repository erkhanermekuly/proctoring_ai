#!/usr/bin/env bash
# Point-in-time recovery: replay archived binary logs on top of a restored dump.
#
#   CONFIRM_RESTORE=<project> infra/backup/pitr.sh BACKUP_ROOT STAMP --until 'YYYY-MM-DD HH:MM:SS' [--dry-run]
#
# Preconditions: `restore.sh BACKUP_ROOT STAMP` has just restored the dump of STAMP; api/worker are
# stopped. --until is UTC (the tools container runs with TZ=UTC; mysqlbinlog --stop-datetime stops
# BEFORE the first event at or after that moment).
#
# What happens:
#   1. the binlogs of the server that produced STAMP (binlog/<server_uuid>/, from the dump's
#      SOURCE_LOG_FILE onwards) are decrypted into a private working directory inside BACKUP_ROOT
#      (mode 0700, removed on exit - they contain personal data);
#   2. mysqlbinlog 8.4 (same release as the server, pinned in the backup-tools image) validates the
#      whole range first; only if that pass succeeds the events are streamed into MySQL with
#      sql_log_bin=0 and --database=<app database> (no replay file on disk);
#   3. --dry-run prints the event count and the last event time instead of applying.
# Run `backup.sh` first when the original server is still alive, so the newest events are archived.
set -euo pipefail
umask 077
# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

[ "$#" -ge 2 ] || die "Usage: CONFIRM_RESTORE=<project> $0 BACKUP_ROOT STAMP --until 'YYYY-MM-DD HH:MM:SS' [--dry-run]"
root=$1
stamp=$2
shift 2
until_utc=""
dry_run=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --until) until_utc=${2:?--until needs a value}; shift 2 ;;
    --dry-run) dry_run=1; shift ;;
    *) die "Unknown option: $1" ;;
  esac
done
[[ $until_utc =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}\ [0-9]{2}:[0-9]{2}:[0-9]{2}$ ]] \
  || die "--until must be 'YYYY-MM-DD HH:MM:SS' (UTC)"
date -u -d "$until_utc" >/dev/null 2>&1 || die "Invalid --until: $until_utc"
case "$root" in /*) ;; *) die "BACKUP_ROOT must be an absolute path" ;; esac
[[ $stamp =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "STAMP must look like 20260929T041500Z"
meta=$root/stamps/$stamp/meta
[ -f "$meta" ] || die "Stamp $stamp not found in $root"

setup_compose
[ "${CONFIRM_RESTORE:-}" = "$PROJECT" ] || [ "$dry_run" = 1 ] \
  || die "Set CONFIRM_RESTORE=$PROJECT to confirm replaying binary logs into project '$PROJECT'"
server_uuid=$(meta_value "$meta" server_uuid)
first_file=$(meta_value "$meta" binlog_file)
position=$(meta_value "$meta" binlog_position)
encryption=$(meta_value "$meta" encryption)
[ -n "$first_file" ] && [[ $position =~ ^[0-9]+$ ]] || die "Stamp $stamp has no binlog coordinates (binlog disabled?)"
[ "$(stamp_epoch "$stamp")" -lt "$(date -u -d "$until_utc" +%s)" ] || die "--until must be after the stamp"
case "$encryption" in age) ext=.age ;; gpg) ext=.gpg ;; *) ext= ;; esac
dir=binlog/$server_uuid
[ -d "$root/$dir" ] || die "No archived binlogs for server $server_uuid in $root/$dir"

files=()
while IFS= read -r name; do
  base=${name%"$ext"}
  if [[ ! $base < $first_file ]]; then files+=("$base"); fi
done < <(find "$root/$dir" -maxdepth 1 -type f -name "binlog.*$ext" -printf '%f\n' | LC_ALL=C sort)
[ "${#files[@]}" -gt 0 ] || die "No archived binlog at or after $first_file"
[ "${files[0]}" = "$first_file" ] || die "Archived binlog $first_file (dump position) is missing"
log "PITR project=$PROJECT stamp=$stamp start=$first_file:$position until='$until_utc' UTC files=${files[*]}"

setup_decryption "$encryption"
load_mysql_credentials
if [ "$dry_run" != 1 ]; then
  running=$(compose ps --status running --services 2>/dev/null || true)
  if grep -qxE 'api|worker' <<<"$running"; then
    die "api/worker of '$PROJECT' are running; stop them before replaying binary logs"
  fi
fi
require_running mysql

work_rel=.pitr-$$-$(date +%s)
mkdir -m 0700 "$root/$work_rel"
[ "$dry_run" = 1 ] || collect_revocations "$root" "$root/$work_rel/revoked"
cleanup() {
  stop_tools
  rm -rf "${root:?}/$work_rel"
}
trap cleanup EXIT
start_tools "$root"

for base in "${files[@]}"; do
  checksum="$root/$dir/$base$ext.sha256"
  if [ -f "$checksum" ]; then
    (cd "$root" && sha256sum --quiet --strict -c "$checksum") || die "Binlog checksum mismatch"
  fi
  tools_exec bash -c 'set -euo pipefail; umask 077; bash /opt/backup/crypt.sh decrypt "$1" < "/backup/$2" > "/backup/$3"' \
    _ "$encryption" "$dir/$base$ext" "$work_rel/$base"
done
binlog_args=(--start-position="$position" --stop-datetime="$until_utc" --database="$MYSQL_DB")
# GTIDs are off in this stack; mysqlbinlog's note about --database and GTIDs is noise.
binlog() {
  tools_exec mysqlbinlog "${binlog_args[@]}" "$@" 2> >(grep -v 'option --database has been used' >&2)
}
paths=()
for base in "${files[@]}"; do paths+=("/backup/$work_rel/$base"); done

# Pass 1: the whole range must decode (a broken/missing file aborts BEFORE anything is applied).
binlog "${paths[@]}" > /dev/null
events=$(binlog "${paths[@]}" | grep -c '^# at ' || true)
last_event=$(binlog "${paths[@]}" \
  | sed -n 's/^#\([0-9]\{6\} [ 0-9]\{1,2\}:[0-9]\{2\}:[0-9]\{2\}\) server id.*/\1/p' | tail -n 1)
log "Replay range decoded: $events event(s), last event at ${last_event:-n/a} (UTC)"
if [ "$dry_run" = 1 ]; then
  log "Dry run: nothing applied"
  exit 0
fi

# Pass 2: apply (sql_log_bin=0 keeps the replay out of the new binlog).
started=$(date +%s)
binlog "${paths[@]}" \
  | compose exec -T -e MYSQL_PWD mysql mysql --user=root --default-character-set=utf8mb4 \
      --init-command='SET SESSION sql_log_bin=0'
# A reference created and revoked after the stamp comes back when --until lies between the two.
apply_revocations "$root/$work_rel/revoked"
log "PITR applied in $(($(date +%s) - started)) s. Next: infra/backup/evidence-reconcile.sh, then 'up migrate' and 'up -d'."
