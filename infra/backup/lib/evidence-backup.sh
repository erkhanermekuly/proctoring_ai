#!/usr/bin/env bash
# Runs INSIDE the backup-tools container (called by infra/backup/backup.sh).
#   evidence-backup.sh STAMP BUCKET
# Snapshot of the private bucket for one backup stamp:
#   /backup/stamps/STAMP/evidence.tsv   key <TAB> sha256 <TAB> size <TAB> content-type, one line per
#                                       object that exists at this stamp (deleted objects are absent);
#   /backup/evidence/blobs/aa/SHA.EXT   content-addressed, ENCRYPTED objects shared by all stamps
#                                       (identity photos are biometric data: never stored in clear);
#   /backup/evidence/index.tsv          cache key/etag/size/mtime -> sha256/content-type, so only new
#                                       or changed objects are downloaded.
# Plaintext exists only transiently in the container tmpfs (/tmp, RAM).
set -euo pipefail
source /opt/backup/crypt.sh

stamp=${1:?stamp}
bucket=${2:?bucket}
case "${ENCRYPTION:?ENCRYPTION is not set}" in age) ext=.age ;; gpg) ext=.gpg ;; *) ext= ;; esac
root=/backup
stamp_dir=$root/stamps/$stamp
blobs=$root/evidence/blobs
index=$root/evidence/index.tsv
mkdir -p "$stamp_dir" "$blobs"
work=$(mktemp -d /tmp/evidence.XXXXXX)
trap 'rm -rf "$work"' EXIT

declare -A cached=()
if [ -f "$index" ]; then
  while IFS=$'\t' read -r key etag size mtime sha ctype; do
    [ -n "$key" ] && cached[$key]="$etag"$'\t'"$size"$'\t'"$mtime"$'\t'"$sha"$'\t'"$ctype"
  done < "$index"
fi

mc ls --recursive --json "src/$bucket" \
  | jq -r 'select(.status == "success" and .type == "file") | [.key, .etag, (.size|tostring), .lastModified] | @tsv' \
  | LC_ALL=C sort > "$work/listing.tsv"

new_objects=0
reused=0
bytes=0
: > "$work/evidence.tsv"
: > "$work/index.tsv"
while IFS=$'\t' read -r key etag size mtime; do
  [ -n "$key" ] || continue
  sha=""
  ctype=""
  entry=${cached[$key]:-}
  if [ -n "$entry" ]; then
    IFS=$'\t' read -r c_etag c_size c_mtime c_sha c_ctype <<<"$entry"
    if [ "$c_etag" = "$etag" ] && [ "$c_size" = "$size" ] && [ "$c_mtime" = "$mtime" ] \
      && [ -f "$blobs/${c_sha:0:2}/$c_sha$ext" ]; then
      sha=$c_sha
      ctype=$c_ctype
      reused=$((reused + 1))
    fi
  fi
  if [ -z "$sha" ]; then
    ctype=$(mc stat --json "src/$bucket/$key" | jq -r '.metadata["Content-Type"] // "application/octet-stream"')
    mc cat "src/$bucket/$key" > "$work/object"
    actual_size=$(stat -c %s "$work/object")
    [ "$actual_size" = "$size" ] || { echo "size mismatch for $key: $actual_size != $size" >&2; exit 1; }
    sha=$(sha256sum "$work/object" | cut -c1-64)
    blob="$blobs/${sha:0:2}/$sha$ext"
    if [ ! -f "$blob" ]; then
      mkdir -p "$blobs/${sha:0:2}"
      encrypt_stream < "$work/object" > "$blob.part"
      mv "$blob.part" "$blob"
    fi
    rm -f "$work/object"
    new_objects=$((new_objects + 1))
  fi
  printf '%s\t%s\t%s\t%s\n' "$key" "$sha" "$size" "$ctype" >> "$work/evidence.tsv"
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$key" "$etag" "$size" "$mtime" "$sha" "$ctype" >> "$work/index.tsv"
  bytes=$((bytes + size))
done < "$work/listing.tsv"

cp "$work/evidence.tsv" "$stamp_dir/.evidence.tsv.part"
mv "$stamp_dir/.evidence.tsv.part" "$stamp_dir/evidence.tsv"
cp "$work/index.tsv" "$index.part"
mv "$index.part" "$index"
count=$(wc -l < "$work/evidence.tsv")
echo "evidence_objects=$count evidence_bytes=$bytes downloaded=$new_objects reused=$reused"
