# shellcheck shell=bash
# Shared helpers of infra/backup/*.sh (host side). Sourced, not executed.
#
# Conventions:
# - The compose project is REQUIRED and explicit (COMPOSE_PROJECT_NAME in the environment or in
#   the env file): the scripts never fall back to a default and never act on another stack.
# - Secrets never appear on a command line: MySQL gets MYSQL_PWD through `exec -e MYSQL_PWD`,
#   mc gets MC_HOST_<alias> through `-e`, age/gpg keys are mounted read-only files.
# - Encryption, mc and mysqlbinlog run in the backup-tools image (compose service `backup-tools`,
#   profile `tools`), so the host needs only docker, bash, coreutils, gzip, awk and flock.

# `bash -x` would print credentials (MC_HOST_*, MYSQL_PWD): tracing is switched off.
case $- in *x*) set +x; echo "note: shell tracing disabled (it would print credentials)" >&2 ;; esac

log() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }
require_tool() { command -v "$1" >/dev/null 2>&1 || die "Required tool not found: $1"; }

BACKUP_LIB_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO_ROOT=$(cd "$BACKUP_LIB_DIR/../../.." && pwd)

# --- compose ---------------------------------------------------------------------------------
setup_compose() {
  require_tool docker
  COMPOSE_FILE_PATH=${COMPOSE_FILE:-$REPO_ROOT/infra/docker/compose.yml}
  [ -f "$COMPOSE_FILE_PATH" ] || die "Compose file not found: $COMPOSE_FILE_PATH (set COMPOSE_FILE)"
  ENV_FILE_PATH=${COMPOSE_ENV_FILE:-$REPO_ROOT/.env}
  [ -f "$ENV_FILE_PATH" ] || die "Env file not found: $ENV_FILE_PATH (set COMPOSE_ENV_FILE)"
  PROJECT=${COMPOSE_PROJECT_NAME:-}
  if [ -z "$PROJECT" ]; then
    PROJECT=$(awk -F= '$1 == "COMPOSE_PROJECT_NAME" { sub(/^[^=]*=/, ""); gsub(/^["'\'']|["'\'']$/, ""); print; exit }' "$ENV_FILE_PATH")
  fi
  [ -n "$PROJECT" ] || die "COMPOSE_PROJECT_NAME is not set (environment or $ENV_FILE_PATH); refusing to guess the stack"
  [[ $PROJECT =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "Unexpected compose project name: $PROJECT"
  export COMPOSE_PROJECT_NAME=$PROJECT
}

compose() {
  docker compose -p "$PROJECT" --env-file "$ENV_FILE_PATH" -f "$COMPOSE_FILE_PATH" "$@"
}

# One variable of the compose interpolation environment (.env + process env); prints nothing else.
compose_env() {
  compose config --environment 2>/dev/null | awk -v key="$1" '
    index($0, key "=") == 1 { print substr($0, length(key) + 2) }'
}

service_container() {
  compose ps -q "$1" 2>/dev/null | head -n 1
}

require_running() {
  local id
  id=$(service_container "$1")
  [ -n "$id" ] || die "Service '$1' of project '$PROJECT' is not running (docker compose -p $PROJECT up -d $1)"
  [ "$(docker inspect -f '{{.State.Running}}' "$id")" = "true" ] || die "Service '$1' of project '$PROJECT' is not running"
}

# --- credentials ----------------------------------------------------------------------------
load_mysql_credentials() {
  local password
  password=${MYSQL_ROOT_PASSWORD:-$(compose_env MYSQL_ROOT_PASSWORD)}
  [ -n "$password" ] || die "MYSQL_ROOT_PASSWORD is not available (export it or keep it in $ENV_FILE_PATH)"
  export MYSQL_PWD=$password
  MYSQL_DB=${MYSQL_DATABASE:-$(compose_env MYSQL_DATABASE)}
  MYSQL_DB=${MYSQL_DB:-proctoring}
  [[ $MYSQL_DB =~ ^[A-Za-z0-9_]+$ ]] || die "Unexpected database name: $MYSQL_DB"
}

mysql_exec() {
  compose exec -T -e MYSQL_PWD mysql mysql --user=root --batch --skip-column-names -e "$1"
}

# --- deleted biometrics -----------------------------------------------------------------------
# A face reference that was revoked (reset by an administrator, withdrawn consent, replaced) must
# stay revoked after a restore of an older stamp, whose dump still holds its encrypted template.
revoked_references() {
  local known
  known=$(mysql_exec "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema='$MYSQL_DB' AND table_name='face_references'")
  [ "$known" = "1" ] || return 0
  mysql_exec "SELECT id FROM \`$MYSQL_DB\`.face_references WHERE status='REVOKED' ORDER BY id"
}

# collect_revocations ROOT FILE: the ids of every stamp in the root and of the database that is
# about to be replaced (when it still answers). Call it before anything is changed.
collect_revocations() {
  local root=$1 out=$2 list rel lists=0
  : > "$out.all"
  for list in "$root"/stamps/*/revoked-references; do
    [ -f "$list" ] || continue
    rel=${list#"$root"/}
    grep -F "  $rel" "$root/$(dirname "$rel")/manifest.sha256" | (cd "$root" && sha256sum --quiet --strict -c -) \
      || die "Checksum verification failed for $rel"
    cat "$list" >> "$out.all"
    lists=$((lists + 1))
  done
  [ "$lists" != 0 ] || log "WARNING: no stamp lists revoked face references (backups of an older version): check them by hand"
  revoked_references >> "$out.all" 2>/dev/null || log "NOTE: the current database does not answer; revocations are taken from the stamps only"
  LC_ALL=C sort -u "$out.all" > "$out"
  rm -f "$out.all"
  if grep -qvE '^[0-9a-f-]{36}$' "$out"; then die "Unexpected id in the list of revoked references"; fi
  log "Revoked face references to keep revoked: $(wc -l < "$out")"
}

# apply_revocations FILE: revokes them again in the restored database and wipes the templates.
apply_revocations() {
  local batch
  [ -s "$1" ] || return 0
  while IFS= read -r batch; do
    cat <<SQL
UPDATE face_references SET status='REVOKED', revoked_at=COALESCE(revoked_at, UTC_TIMESTAMP(6)), embedding_encrypted=NULL
  WHERE id IN ($batch) AND (status <> 'REVOKED' OR embedding_encrypted IS NOT NULL);
UPDATE users SET face_enrolled_at=NULL WHERE face_enrolled_at IS NOT NULL
  AND id IN (SELECT user_id FROM face_references WHERE id IN ($batch))
  AND id NOT IN (SELECT user_id FROM face_references WHERE status='ACTIVE');
SQL
  done < <(sed "s/.*/'&'/" "$1" | xargs -d '\n' -n 500 | tr ' ' ',') \
    | compose exec -T -e MYSQL_PWD mysql mysql --user=root --init-command='SET SESSION sql_log_bin=0' "$MYSQL_DB"
  log "Face references revoked after the backup stay revoked"
}

urlencode() {
  local input=$1 out="" i ch
  for ((i = 0; i < ${#input}; i++)); do
    ch=${input:i:1}
    case "$ch" in
      [A-Za-z0-9._~-]) out+=$ch ;;
      *) out+=$(printf '%%%02X' "'$ch") ;;
    esac
  done
  printf '%s' "$out"
}

# Exports MC_HOST_<alias> for the MinIO root account (backup and restore need every object).
load_minio_credentials() {
  local alias=$1 user password endpoint
  user=${MINIO_ROOT_USER:-$(compose_env MINIO_ROOT_USER)}
  password=${MINIO_ROOT_PASSWORD:-$(compose_env MINIO_ROOT_PASSWORD)}
  [ -n "$user" ] && [ -n "$password" ] || die "MINIO_ROOT_USER/MINIO_ROOT_PASSWORD are not available"
  endpoint=${MINIO_ENDPOINT:-$(compose_env MINIO_ENDPOINT)}
  endpoint=${endpoint:-minio:9000}
  export "MC_HOST_$alias=http://$(urlencode "$user"):$(urlencode "$password")@$endpoint"
  BUCKET=${MINIO_EVIDENCE_BUCKET:-$(compose_env MINIO_EVIDENCE_BUCKET)}
  BUCKET=${BUCKET:-proctoring-evidence}
  [[ $BUCKET =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || die "Unexpected bucket name: $BUCKET"
}

# --- encryption (performed inside the tools container) -----------------------------------------
# Sets ENCRYPTION (age|gpg|none), ENC_EXT (file suffix, used by callers) and TOOLS_MOUNTS.
# shellcheck disable=SC2034
setup_encryption() {
  TOOLS_MOUNTS=()
  if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then
    ENCRYPTION=age
    ENC_EXT=.age
  elif [ -n "${BACKUP_GPG_PASSPHRASE_FILE:-}" ]; then
    [ -r "$BACKUP_GPG_PASSPHRASE_FILE" ] || die "BACKUP_GPG_PASSPHRASE_FILE is not readable"
    ENCRYPTION=gpg
    ENC_EXT=.gpg
    TOOLS_MOUNTS+=(-v "$(realpath "$BACKUP_GPG_PASSPHRASE_FILE"):/run/secrets/backup-passphrase:ro")
  elif [ "${ALLOW_UNENCRYPTED_BACKUP:-0}" = "1" ]; then
    ENCRYPTION=none
    ENC_EXT=
    log "WARNING: writing an UNENCRYPTED backup (ALLOW_UNENCRYPTED_BACKUP=1); never in production"
  else
    die "Refusing to write an unencrypted backup: set BACKUP_AGE_RECIPIENT (preferred) or BACKUP_GPG_PASSPHRASE_FILE"
  fi
  export ENCRYPTION BACKUP_AGE_RECIPIENT
}

# Mounts for decrypting files of the given kind (age|gpg|none).
setup_decryption() {
  TOOLS_MOUNTS=()
  case "$1" in
    age)
      [ -r "${BACKUP_AGE_IDENTITY_FILE:-}" ] || die "Backup is age-encrypted: set BACKUP_AGE_IDENTITY_FILE (private key)"
      TOOLS_MOUNTS+=(-v "$(realpath "$BACKUP_AGE_IDENTITY_FILE"):/run/secrets/backup-identity:ro")
      ;;
    gpg)
      [ -r "${BACKUP_GPG_PASSPHRASE_FILE:-}" ] || die "Backup is gpg-encrypted: set BACKUP_GPG_PASSPHRASE_FILE"
      TOOLS_MOUNTS+=(-v "$(realpath "$BACKUP_GPG_PASSPHRASE_FILE"):/run/secrets/backup-passphrase:ro")
      ;;
    none) ;;
    *) die "Unknown encryption: $1" ;;
  esac
}

# --- backup-tools container ------------------------------------------------------------------
# One long-lived tools container per run (docker exec per stream is much cheaper than a new
# container). It runs as the invoking user, so files in the backup root are never root-owned.
start_tools() {
  local root=$1
  shift
  TOOLS_CTR=$(compose --profile tools run -d --rm --no-deps --user "$(id -u):$(id -g)" \
    -e TZ=UTC -e ENCRYPTION -e BACKUP_AGE_RECIPIENT "$@" "${TOOLS_MOUNTS[@]}" \
    -v "$root:/backup" -v "$BACKUP_LIB_DIR:/opt/backup:ro" \
    backup-tools sleep infinity | tail -n 1)
  [ -n "$TOOLS_CTR" ] || die "Could not start the backup-tools container"
}

stop_tools() {
  if [ -n "${TOOLS_CTR:-}" ]; then
    docker rm -f "$TOOLS_CTR" >/dev/null 2>&1 || true
    TOOLS_CTR=
  fi
}

tools_exec() {
  docker exec -i "$TOOLS_CTR" "$@"
}

# Stamp YYYYMMDDTHHMMSSZ -> Unix seconds.
stamp_epoch() {
  local s=$1
  date -u -d "${s:0:4}-${s:4:2}-${s:6:2} ${s:9:2}:${s:11:2}:${s:13:2}" +%s
}

meta_value() {
  awk -F= -v key="$2" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$1"
}
