#!/usr/bin/env bash
# Runs INSIDE the backup-tools container (called by infra/backup/restore.sh).
#   evidence-restore.sh STAMP BUCKET ENCRYPTION PRUNE(0|1) FORCE(0|1)
# Restores exactly the objects listed in /backup/stamps/STAMP/evidence.tsv into dst/BUCKET:
# every blob is decrypted into tmpfs, its SHA-256 compared with the manifest value, and the
# object uploaded with its original Content-Type. PRUNE=1 removes bucket objects that are not
# listed (they did not exist at STAMP; e.g. identity photos deleted by retention stay deleted).
# FORCE=0 skips objects that already exist with the same size.
set -euo pipefail
source /opt/backup/crypt.sh

stamp=${1:?stamp}
bucket=${2:?bucket}
mode=${3:?encryption mode}
prune=${4:-1}
force=${5:-0}
case "$mode" in age) ext=.age ;; gpg) ext=.gpg ;; none) ext= ;; *) echo "bad mode" >&2; exit 2 ;; esac
root=/backup
list=$root/stamps/$stamp/evidence.tsv
[ -f "$list" ] || { echo "no evidence list for stamp $stamp" >&2; exit 1; }
work=$(mktemp -d /tmp/restore.XXXXXX)
trap 'rm -rf "$work"' EXIT

mc mb --ignore-existing "dst/$bucket" >/dev/null
mc anonymous set none "dst/$bucket" >/dev/null
mc ls --recursive --json "dst/$bucket" \
  | jq -r 'select(.status == "success" and .type == "file") | [.key, (.size|tostring)] | @tsv' \
  | LC_ALL=C sort > "$work/existing.tsv"
declare -A existing=()
while IFS=$'\t' read -r key size; do [ -n "$key" ] && existing[$key]=$size; done < "$work/existing.tsv"

restored=0
skipped=0
declare -A listed=()
while IFS=$'\t' read -r key sha size ctype; do
  [ -n "$key" ] || continue
  listed[$key]=1
  if [ "$force" != "1" ] && [ "${existing[$key]:-}" = "$size" ]; then
    skipped=$((skipped + 1))
    continue
  fi
  blob="$root/evidence/blobs/${sha:0:2}/$sha$ext"
  [ -f "$blob" ] || { echo "missing blob for $key ($sha)" >&2; exit 1; }
  decrypt_stream "$mode" < "$blob" > "$work/object"
  actual=$(sha256sum "$work/object" | cut -c1-64)
  [ "$actual" = "$sha" ] || { echo "SHA-256 mismatch for $key" >&2; exit 1; }
  mc cp --quiet --attr "Content-Type=$ctype" "$work/object" "dst/$bucket/$key" >/dev/null
  rm -f "$work/object"
  restored=$((restored + 1))
done < "$list"

pruned=0
if [ "$prune" = "1" ]; then
  while IFS=$'\t' read -r key size; do
    [ -n "$key" ] || continue
    if [ -z "${listed[$key]:-}" ]; then
      mc rm --quiet "dst/$bucket/$key" >/dev/null
      pruned=$((pruned + 1))
    fi
  done < "$work/existing.tsv"
fi
echo "restored=$restored skipped_existing=$skipped pruned=$pruned listed=${#listed[@]}"
