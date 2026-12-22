#!/usr/bin/env bash
# Backup of the proctoring stack (ТЗ §26, §28: RPO <= 15 min with cron, restore tested).
#
#   COMPOSE_PROJECT_NAME=proctoring BACKUP_AGE_RECIPIENT=age1... infra/backup/backup.sh /srv/proctoring-backups/proctoring
#
# One run = one stamp (UTC, YYYYMMDDTHHMMSSZ) in BACKUP_ROOT (one root per compose project):
#   mysql/STAMP.sql.gz.age              consistent mysqldump (--single-transaction, --source-data=2)
#   binlog/SERVER_UUID/binlog.N.age     closed binary logs, per server_uuid (a restored/recreated
#                                       server starts a new directory: file names never collide)
#   evidence/blobs/aa/SHA256.age        encrypted, content-addressed objects of the evidence bucket
#   stamps/STAMP/evidence.tsv           objects that exist at STAMP (key, sha256, size, Content-Type)
#   stamps/STAMP/revoked-references     ids of revoked face references (no biometrics): a restore
#                                       of an older stamp must not bring their templates back
#   stamps/STAMP/meta                   project, versions, binlog coordinates, counts
#   stamps/STAMP/manifest.sha256        SHA-256 of the dump, meta, evidence list and new binlogs
#
# Environment:
#   COMPOSE_PROJECT_NAME         required (or in the env file): the stack to back up
#   COMPOSE_ENV_FILE             env file of the stack (default: <repo>/.env); COMPOSE_FILE likewise
#   BACKUP_AGE_RECIPIENT         age public key(s), space separated (preferred; private key off-host)
#   BACKUP_GPG_PASSPHRASE_FILE   fallback: gpg --symmetric AES-256 with this passphrase file
#   ALLOW_UNENCRYPTED_BACKUP=1   throw-away environments only
#   BACKUP_INCLUDE_EVIDENCE      1 (default) | 0
#   BACKUP_RETENTION_DAYS        prune stamps older than N days over the whole root (the newest
#                                stamp is always kept), plus binlogs/blobs no kept stamp needs
#   BACKUP_METRICS_DIR           node-exporter textfile directory (metric of the last success)
# Needs on the host: docker (compose v2.24+), bash, coreutils, gzip, awk, flock. age/gpg, mc and
# mysqlbinlog run in the backup-tools image (built on first use).
set -euo pipefail
umask 077
# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

root=${1:-${BACKUP_ROOT:-}}
[ -n "$root" ] || die "Usage: $0 BACKUP_ROOT (or set BACKUP_ROOT)"
case "$root" in /*) ;; *) die "BACKUP_ROOT must be an absolute path" ;; esac
[ "$root" != "/" ] || die "Root cannot be a backup target"
[ ! -L "$root" ] || die "BACKUP_ROOT cannot be a symbolic link"
for tool in gzip sha256sum awk flock realpath; do require_tool "$tool"; done

setup_compose
setup_encryption
load_mysql_credentials
include_evidence=${BACKUP_INCLUDE_EVIDENCE:-1}
require_running mysql
if [ "$include_evidence" = "1" ]; then
  load_minio_credentials src
  require_running minio
fi

mkdir -p "$root/mysql" "$root/binlog" "$root/evidence/blobs" "$root/stamps"
chmod 700 "$root"
exec 9>"$root/.backup.lock"
flock -n 9 || die "Another backup is running for $root"

started=$(date +%s)
stamp=$(date -u +%Y%m%dT%H%M%SZ)
stamp_dir=$root/stamps/$stamp
[ ! -e "$stamp_dir" ] || die "Stamp $stamp already exists"
mkdir -p "$stamp_dir"
work=$(mktemp -d)
succeeded=0
dump_rel=""

write_failure_metric() {
  [ -n "${BACKUP_METRICS_DIR:-}" ] && [ -d "$BACKUP_METRICS_DIR" ] || return 0
  local file="$BACKUP_METRICS_DIR/proctoring_backup_${PROJECT}_failure.prom"
  {
    echo "# HELP proctoring_backup_last_failure_timestamp_seconds Unix time of the last failed backup run."
    echo "# TYPE proctoring_backup_last_failure_timestamp_seconds gauge"
    echo "proctoring_backup_last_failure_timestamp_seconds{project=\"$PROJECT\"} $(date +%s)"
  } > "$file.tmp" && chmod 0644 "$file.tmp" && mv "$file.tmp" "$file"
}

cleanup() {
  stop_tools
  rm -rf "$work"
  if [ "$succeeded" != "1" ]; then
    find "$root/mysql" "$root/binlog" -name '*.part' -delete 2>/dev/null || true
    [ -z "$dump_rel" ] || rm -f "${root:?}/$dump_rel"
    rm -rf "$stamp_dir"
    write_failure_metric || true
    log "Backup FAILED (stamp $stamp removed)"
  fi
}
trap cleanup EXIT

log "Backup started: project=$PROJECT stamp=$stamp root=$root encryption=$ENCRYPTION"
if [ "$include_evidence" = "1" ]; then
  start_tools "$root" -e MC_HOST_src
else
  start_tools "$root"
fi

# --- MySQL dump (consistent snapshot + binlog coordinates) ----------------------------------------
log_bin=$(mysql_exec "SELECT @@log_bin" | tr -d '[:space:]')
server_uuid=$(mysql_exec "SELECT @@server_uuid" | tr -d '[:space:]')
[[ $server_uuid =~ ^[0-9a-f-]{36}$ ]] || die "Unexpected server_uuid: $server_uuid"
mysql_version=$(mysql_exec "SELECT VERSION()" | tr -d '[:space:]')
dump_args=(--user=root --single-transaction --routines --triggers --events
  --set-gtid-purged=OFF --no-tablespaces --default-character-set=utf8mb4)
if [ "$log_bin" = "1" ]; then
  dump_args+=(--source-data=2)
else
  log "WARNING: binary logging is disabled; point-in-time recovery will not be possible"
fi
dump_rel="mysql/$stamp.sql.gz$ENC_EXT"
compose exec -T -e MYSQL_PWD mysql mysqldump "${dump_args[@]}" "$MYSQL_DB" \
  | awk -v out="$work/coordinates" '
      !found && /CHANGE (REPLICATION SOURCE|MASTER) TO/ { print > out; close(out); found = 1 }
      { print }' \
  | gzip -6 \
  | tools_exec bash /opt/backup/crypt.sh encrypt > "$root/$dump_rel.part"
[ -s "$root/$dump_rel.part" ] || die "Dump is empty"
mv "$root/$dump_rel.part" "$root/$dump_rel"
binlog_file=""
binlog_position=""
if [ -s "$work/coordinates" ]; then
  binlog_file=$(sed -n "s/.*SOURCE_LOG_FILE='\([^']*\)'.*/\1/p; s/.*MASTER_LOG_FILE='\([^']*\)'.*/\1/p" "$work/coordinates" | head -n 1)
  binlog_position=$(sed -n 's/.*SOURCE_LOG_POS=\([0-9]*\).*/\1/p; s/.*MASTER_LOG_POS=\([0-9]*\).*/\1/p' "$work/coordinates" | head -n 1)
fi
log "MySQL dump: $dump_rel ($(du -h "$root/$dump_rel" | cut -f1)), binlog position ${binlog_file:-n/a}:${binlog_position:-n/a}"

# Row counts right after the dump (exact COUNT(*); equal to the dump when the system is quiet).
tables=$(mysql_exec "SELECT table_name FROM information_schema.tables WHERE table_schema='$MYSQL_DB' AND table_type='BASE TABLE' ORDER BY table_name")
counts_sql=""
for table in $tables; do
  [[ $table =~ ^[A-Za-z0-9_]+$ ]] || continue
  counts_sql+="${counts_sql:+ UNION ALL }SELECT '$table', COUNT(*) FROM \`$MYSQL_DB\`.\`$table\`"
done
[ -z "$counts_sql" ] || mysql_exec "$counts_sql" > "$work/row-counts.tsv"

# --- revoked face references -----------------------------------------------------------------------
# Taken after the dump, so nothing revoked before the dump is missing. Only random ids: neither the
# person nor the template can be derived from them.
revoked_references > "$stamp_dir/revoked-references"
log "Revoked face references listed: $(wc -l < "$stamp_dir/revoked-references")"

# --- binary logs (closed ones), archived per server_uuid -----------------------------------------
archived=()
if [ "$log_bin" = "1" ]; then
  datadir=$(mysql_exec "SELECT @@datadir" | tr -d '[:space:]')
  [[ $datadir =~ ^/[A-Za-z0-9._/-]+$ ]] || die "Unexpected datadir: $datadir"
  mysql_exec "FLUSH BINARY LOGS" >/dev/null
  mapfile -t logs < <(mysql_exec "SHOW BINARY LOGS" | awk '{print $1}')
  mkdir -p "$root/binlog/$server_uuid"
  # The last entry is the active log; all others are closed and immutable.
  for ((i = 0; i < ${#logs[@]} - 1; i++)); do
    name=${logs[$i]}
    [[ $name =~ ^[A-Za-z0-9._-]+$ ]] || die "Unexpected binary log name: $name"
    rel="binlog/$server_uuid/$name$ENC_EXT"
    [ ! -f "$root/$rel" ] || continue
    compose exec -T mysql cat "${datadir%/}/$name" \
      | tools_exec bash /opt/backup/crypt.sh encrypt > "$root/$rel.part"
    mv "$root/$rel.part" "$root/$rel"
    (cd "$root" && sha256sum "$rel") > "$root/$rel.sha256"
    archived+=("$rel")
  done
  log "Binary logs archived: ${#archived[@]} new file(s) in binlog/$server_uuid"
fi

# --- evidence bucket -------------------------------------------------------------------------------
evidence_objects=0
evidence_bytes=0
if [ "$include_evidence" = "1" ]; then
  summary=$(tools_exec bash /opt/backup/evidence-backup.sh "$stamp" "$BUCKET")
  evidence_objects=$(sed -n 's/.*evidence_objects=\([0-9]*\).*/\1/p' <<<"$summary")
  evidence_bytes=$(sed -n 's/.*evidence_bytes=\([0-9]*\).*/\1/p' <<<"$summary")
  log "Evidence: $summary"
fi

# --- meta + manifest ------------------------------------------------------------------------------
{
  echo "stamp=$stamp"
  echo "created_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "project=$PROJECT"
  echo "mysql_database=$MYSQL_DB"
  echo "mysql_version=$mysql_version"
  echo "server_uuid=$server_uuid"
  echo "binlog_enabled=$log_bin"
  echo "binlog_file=$binlog_file"
  echo "binlog_position=$binlog_position"
  echo "dump=$dump_rel"
  echo "encryption=$ENCRYPTION"
  echo "evidence_included=$include_evidence"
  echo "evidence_bucket=${BUCKET:-}"
  echo "evidence_objects=$evidence_objects"
  echo "evidence_bytes=$evidence_bytes"
  if [ -f "$work/row-counts.tsv" ]; then
    awk -F'\t' '{ print "rows." $1 "=" $2 }' "$work/row-counts.tsv"
  fi
} > "$stamp_dir/meta"
(
  cd "$root"
  files=("$dump_rel" "stamps/$stamp/meta" "stamps/$stamp/revoked-references")
  [ ! -f "stamps/$stamp/evidence.tsv" ] || files+=("stamps/$stamp/evidence.tsv")
  # Binlogs have individual checksums: retention can remove logs predating the oldest
  # snapshot without invalidating the manifest of a retained SQL/evidence snapshot.
  sha256sum "${files[@]}" > "stamps/$stamp/.manifest.part"
  mv "stamps/$stamp/.manifest.part" "stamps/$stamp/manifest.sha256"
)
log "Manifest: stamps/$stamp/manifest.sha256"

# --- retention over the whole root ---------------------------------------------------------------
prune() {
  local days=$1 cutoff s oldest oldest_epoch uuid first_needed dir file base newest
  [[ $days =~ ^[0-9]+$ ]] || die "BACKUP_RETENTION_DAYS must be an integer"
  cutoff=$(($(date +%s) - days * 86400))
  local -a all=() keep=()
  mapfile -t all < <(find "$root/stamps" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' \
    | grep -E '^[0-9]{8}T[0-9]{6}Z$' | LC_ALL=C sort)
  for s in "${all[@]}"; do
    if [ "$(stamp_epoch "$s")" -ge "$cutoff" ] || [ "$s" = "${all[-1]}" ]; then
      keep+=("$s")
    else
      rm -rf "${root:?}/stamps/$s"
      rm -f "$root/mysql/$s.sql.gz" "$root/mysql/$s.sql.gz.age" "$root/mysql/$s.sql.gz.gpg"
      log "pruned stamp $s"
    fi
  done
  oldest=${keep[0]}
  oldest_epoch=$(stamp_epoch "$oldest")
  uuid=$(meta_value "$root/stamps/$oldest/meta" server_uuid)
  first_needed=$(meta_value "$root/stamps/$oldest/meta" binlog_file)
  for dir in "$root"/binlog/*/; do
    [ -d "$dir" ] || continue
    if [ "$(basename "$dir")" = "$uuid" ] && [ -n "$first_needed" ]; then
      for file in "$dir"*; do
        [ -f "$file" ] || continue
        base=$(basename "$file")
        base=${base%.age}
        base=${base%.gpg}
        [[ $file == *.sha256 ]] && continue
        if [[ $base < $first_needed ]]; then rm -f "$file" "$file.sha256"; log "pruned binlog $(basename "$dir")/$base"; fi
      done
    else
      newest=$(find "$dir" -type f -printf '%T@\n' | sort -n | tail -n 1)
      if [ -z "$newest" ] || [ "${newest%.*}" -lt "$oldest_epoch" ]; then
        rm -rf "$dir"
        log "pruned binlog directory of retired server $(basename "$dir")"
      fi
    fi
  done
  # Evidence blobs referenced by no kept stamp (e.g. objects deleted by retention long ago).
  for s in "${keep[@]}"; do
    [ ! -f "$root/stamps/$s/evidence.tsv" ] || cut -f2 "$root/stamps/$s/evidence.tsv"
  done | LC_ALL=C sort -u > "$work/referenced"
  find "$root/evidence/blobs" -type f ! -name '*.part' -printf '%f\n' \
    | sed -E 's/\.(age|gpg)$//' | LC_ALL=C sort -u > "$work/present"
  local removed=0 sha
  while read -r sha; do
    rm -f "$root/evidence/blobs/${sha:0:2}/$sha" "$root/evidence/blobs/${sha:0:2}/$sha.age" \
      "$root/evidence/blobs/${sha:0:2}/$sha.gpg"
    removed=$((removed + 1))
  done < <(LC_ALL=C comm -23 "$work/present" "$work/referenced")
  [ "$removed" = 0 ] || log "pruned $removed unreferenced evidence blob(s)"
}
if [ -n "${BACKUP_RETENTION_DAYS:-}" ]; then
  prune "$BACKUP_RETENTION_DAYS"
fi

# --- metrics for Prometheus (node-exporter textfile collector) -------------------------------------
finished=$(date +%s)
if [ -n "${BACKUP_METRICS_DIR:-}" ]; then
  if [ -d "$BACKUP_METRICS_DIR" ] && [ -w "$BACKUP_METRICS_DIR" ]; then
    metrics_file="$BACKUP_METRICS_DIR/proctoring_backup_${PROJECT}.prom"
    {
      echo "# HELP proctoring_backup_last_success_timestamp_seconds Unix time of the last successful backup."
      echo "# TYPE proctoring_backup_last_success_timestamp_seconds gauge"
      echo "proctoring_backup_last_success_timestamp_seconds{project=\"$PROJECT\"} $finished"
      echo "# HELP proctoring_backup_last_duration_seconds Duration of the last successful backup."
      echo "# TYPE proctoring_backup_last_duration_seconds gauge"
      echo "proctoring_backup_last_duration_seconds{project=\"$PROJECT\"} $((finished - started))"
      echo "# HELP proctoring_backup_last_dump_bytes Size of the last encrypted MySQL dump."
      echo "# TYPE proctoring_backup_last_dump_bytes gauge"
      echo "proctoring_backup_last_dump_bytes{project=\"$PROJECT\"} $(stat -c %s "$root/$dump_rel")"
      echo "# HELP proctoring_backup_evidence_objects Objects in the evidence bucket at the last backup."
      echo "# TYPE proctoring_backup_evidence_objects gauge"
      echo "proctoring_backup_evidence_objects{project=\"$PROJECT\"} $evidence_objects"
      echo "# HELP proctoring_backup_root_bytes Disk usage of the backup root."
      echo "# TYPE proctoring_backup_root_bytes gauge"
      echo "proctoring_backup_root_bytes{project=\"$PROJECT\"} $(du -sb "$root" | cut -f1)"
    } > "$metrics_file.tmp"
    chmod 0644 "$metrics_file.tmp"
    mv "$metrics_file.tmp" "$metrics_file"
  else
    log "WARNING: BACKUP_METRICS_DIR=$BACKUP_METRICS_DIR is not a writable directory; metric not written"
  fi
fi

succeeded=1
log "Backup completed: stamp=$stamp in $((finished - started)) s"
echo "$stamp"
