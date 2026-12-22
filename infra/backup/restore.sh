#!/usr/bin/env bash
# Destructive restore of one backup stamp written by backup.sh.
#
#   CONFIRM_RESTORE=<project> infra/backup/restore.sh BACKUP_ROOT STAMP [options]
#
# The confirmation must repeat the compose project name, so a restore can never hit another stack
# on the same host. Before anything is touched: the stamp manifest is verified (SHA-256), every
# evidence blob of the stamp must exist, api/worker must be stopped, mysql (and minio) running.
# Then: DROP/CREATE the database and load the dump (sql_log_bin=0, so PITR replay stays clean),
# restore exactly the objects listed for the stamp (SHA-256 checked, original Content-Type) and
# remove bucket objects that did not exist at the stamp, finally reconcile bucket vs database.
# Face references revoked after the stamp are revoked again: their templates and photos do not
# come back (lists of all stamps in BACKUP_ROOT and of the current database, if it answers).
#
# Options:
#   --evidence-stamp S   restore evidence of another stamp (e.g. the newest one before a PITR target)
#   --skip-evidence      MySQL only
#   --evidence-only      objects only, the database is not touched (e.g. MinIO KMS key rotation:
#                        fresh backup -> new MinIO volume/key -> --evidence-only restore)
#   --keep-extra-objects do not remove bucket objects missing from the stamp list
#   --force-evidence     re-upload objects that already exist with the same size
# Environment: COMPOSE_PROJECT_NAME / COMPOSE_ENV_FILE / COMPOSE_FILE as in backup.sh,
#   BACKUP_AGE_IDENTITY_FILE (age private key) or BACKUP_GPG_PASSPHRASE_FILE,
#   ALLOW_RESTORE_WITH_ACTIVE_API=1 (not recommended), RESTORE_DELETE_ORPHANS=1 (delete bucket
#   objects that no database row references after the restore; default: report only).
set -euo pipefail
umask 077
# shellcheck source=lib/common.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

[ "$#" -ge 2 ] || die "Usage: CONFIRM_RESTORE=<project> $0 BACKUP_ROOT STAMP [--evidence-stamp S] [--skip-evidence | --evidence-only] [--keep-extra-objects] [--force-evidence]"
root=$1
stamp=$2
shift 2
evidence_stamp=$stamp
skip_evidence=0
evidence_only=0
prune=1
force=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --evidence-stamp) evidence_stamp=${2:?--evidence-stamp needs a value}; shift 2 ;;
    --skip-evidence) skip_evidence=1; shift ;;
    --evidence-only) evidence_only=1; shift ;;
    --keep-extra-objects) prune=0; shift ;;
    --force-evidence) force=1; shift ;;
    *) die "Unknown option: $1" ;;
  esac
done
case "$root" in /*) ;; *) die "BACKUP_ROOT must be an absolute path" ;; esac
[ -d "$root" ] && [ ! -L "$root" ] || die "Invalid backup root: $root"
[ "$skip_evidence$evidence_only" != "11" ] || die "--skip-evidence and --evidence-only exclude each other"
for s in "$stamp" "$evidence_stamp"; do
  [[ $s =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || die "STAMP must look like 20260929T041500Z"
done
for tool in gunzip sha256sum awk realpath; do require_tool "$tool"; done

setup_compose
log "Target: project=$PROJECT env=$ENV_FILE_PATH"
[ "${CONFIRM_RESTORE:-}" = "$PROJECT" ] \
  || die "Set CONFIRM_RESTORE=$PROJECT to confirm the DESTRUCTIVE restore of project '$PROJECT'"

meta=$root/stamps/$stamp/meta
[ -f "$meta" ] || die "Stamp $stamp not found in $root"
manifest=stamps/$stamp/manifest.sha256
[ -f "$root/$manifest" ] || die "Manifest $manifest is missing; refusing to restore an unverifiable backup"
dump_rel=$(meta_value "$meta" dump)
encryption=$(meta_value "$meta" encryption)
backup_project=$(meta_value "$meta" project)
[ "$backup_project" = "$PROJECT" ] || log "NOTE: stamp was taken from project '$backup_project', restoring into '$PROJECT'"
grep -q "  $dump_rel\$" "$root/$manifest" || die "Manifest does not list the dump $dump_rel"

log "Verifying $manifest"
(cd "$root" && sha256sum --quiet --strict -c "$manifest") || die "Checksum verification failed for $stamp"
if [ "$skip_evidence" != "1" ]; then
  evidence_list=$root/stamps/$evidence_stamp/evidence.tsv
  [ -f "$evidence_list" ] || die "No evidence list for stamp $evidence_stamp"
  if [ "$evidence_stamp" != "$stamp" ]; then
    (cd "$root" && sha256sum --quiet --strict -c "stamps/$evidence_stamp/manifest.sha256") \
      || die "Checksum verification failed for evidence stamp $evidence_stamp"
  fi
  evidence_encryption=$(meta_value "$root/stamps/$evidence_stamp/meta" encryption)
  [ "$evidence_encryption" = "$encryption" ] || die "Dump and evidence stamps use different encryption"
  case "$encryption" in age) ext=.age ;; gpg) ext=.gpg ;; *) ext= ;; esac
  missing=0
  while IFS=$'\t' read -r _ sha _ _; do
    [ -f "$root/evidence/blobs/${sha:0:2}/$sha$ext" ] || missing=$((missing + 1))
  done < "$evidence_list"
  [ "$missing" = 0 ] || die "$missing evidence blob(s) of stamp $evidence_stamp are missing"
fi
log "Backup verified"

setup_decryption "$encryption"
load_mysql_credentials
[ "$skip_evidence" = "1" ] || load_minio_credentials dst
running=$(compose ps --status running --services 2>/dev/null || true)
if grep -qxE 'api|worker' <<<"$running"; then
  [ "${ALLOW_RESTORE_WITH_ACTIVE_API:-0}" = "1" ] \
    || die "api/worker of '$PROJECT' are running. Stop them first (docker compose ... stop api worker web)"
  log "WARNING: restoring while api/worker are running (ALLOW_RESTORE_WITH_ACTIVE_API=1)"
fi
require_running mysql
[ "$skip_evidence" = "1" ] || require_running minio

work=$(mktemp -d)
trap 'stop_tools; rm -rf "$work"' EXIT
[ "$evidence_only" = "1" ] || collect_revocations "$root" "$work/revoked"
if [ "$skip_evidence" = "1" ]; then start_tools "$root"; else start_tools "$root" -e MC_HOST_dst; fi

started=$(date +%s)
if [ "$evidence_only" = "1" ]; then
  log "Evidence only: the database of '$PROJECT' is not touched"
else
  log "Restoring MySQL database '$MYSQL_DB' of project '$PROJECT' from $dump_rel"
  mysql_exec "DROP DATABASE IF EXISTS \`$MYSQL_DB\`; CREATE DATABASE \`$MYSQL_DB\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
  tools_exec bash /opt/backup/crypt.sh decrypt "$encryption" < "$root/$dump_rel" \
    | gunzip -c \
    | compose exec -T -e MYSQL_PWD mysql mysql --user=root --default-character-set=utf8mb4 \
        --init-command='SET SESSION sql_log_bin=0' "$MYSQL_DB"
  apply_revocations "$work/revoked"
  log "MySQL restored in $(($(date +%s) - started)) s"
fi

if [ "$skip_evidence" != "1" ]; then
  evidence_started=$(date +%s)
  summary=$(tools_exec bash /opt/backup/evidence-restore.sh "$evidence_stamp" "$BUCKET" "$encryption" "$prune" "$force")
  log "Evidence (stamp $evidence_stamp): $summary in $(($(date +%s) - evidence_started)) s"
  # The stamp may list photos of references that are revoked now: they do not stay.
  mysql_exec "SELECT object_key FROM \`$MYSQL_DB\`.face_references WHERE status='REVOKED' AND object_key IS NOT NULL" \
    | LC_ALL=C sort -u > "$work/revoked-objects"
  tools_exec mc ls --recursive --json "dst/$BUCKET" \
    | tools_exec jq -r 'select(.status == "success" and .type == "file") | .key' \
    | LC_ALL=C sort -u | LC_ALL=C comm -12 - "$work/revoked-objects" > "$work/revoked-present"
  if [ -s "$work/revoked-present" ]; then
    sed "s|^|dst/$BUCKET/|" "$work/revoked-present" | tools_exec mc rm --force --stdin >/dev/null
    log "Removed $(wc -l < "$work/revoked-present") photo(s) of revoked face references"
  fi
  stop_tools
  reconcile_args=()
  [ "${RESTORE_DELETE_ORPHANS:-0}" != "1" ] || reconcile_args+=(--delete-orphans)
  "$script_dir/evidence-reconcile.sh" "${reconcile_args[@]}" || log "WARNING: evidence reconciliation reported problems"
fi

cat >&2 <<EOF
Restore of stamp $stamp into project '$PROJECT' completed.
Next steps:
  1. Point-in-time recovery (optional, api/worker still stopped):
       CONFIRM_RESTORE=$PROJECT infra/backup/pitr.sh $root $stamp --until 'YYYY-MM-DD HH:MM:SS'   (UTC)
  2. Apply newer migrations:  docker compose -p $PROJECT --env-file $ENV_FILE_PATH -f $COMPOSE_FILE_PATH up migrate
  3. Start the application:    docker compose -p $PROJECT --env-file $ENV_FILE_PATH -f $COMPOSE_FILE_PATH up -d
  4. Verify /api/v1/ready, row counts against $meta, a login and one report.
  5. Redis is not backed up (rate limits, token denylist): rotate JWT_SECRET if access tokens
     issued after the backup must stop working (all users sign in again).
EOF
