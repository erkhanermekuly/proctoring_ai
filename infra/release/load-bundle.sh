#!/usr/bin/env bash
# Load an offline bundle made by make-bundle.sh on an air-gapped host.
#
#   infra/release/load-bundle.sh BUNDLE_DIR
#
# Verifies SHA256SUMS, runs `docker load` and checks that every image of images.txt is present
# with the recorded image ID. Then start the stack without building or pulling:
#   docker compose --env-file .env -f infra/docker/compose.yml -f infra/docker/compose.offline.yml up -d
set -euo pipefail
bundle=${1:?usage: $0 BUNDLE_DIR}
cd "$bundle"
sha256sum --strict -c SHA256SUMS
shopt -s nullglob
archives=(proctoring-images-*.tar.gz)
[[ ${#archives[@]} == 1 ]] || { echo "Expected one image archive" >&2; exit 1; }
archive=${archives[0]}
for item in "$archive" images.txt; do
  [[ -f "$item" && ! -L "$item" ]] || exit 1
  grep -Fxq -- "$(sha256sum -- "$item")" SHA256SUMS || {
    echo "Missing checksum for $item" >&2
    exit 1
  }
done
gunzip -c "$archive" | docker load
status=0
while IFS=$'\t' read -r reference tag id; do
  if [ "$(docker image inspect --format '{{.Id}}' "$reference" 2>/dev/null || true)" = "$id" ]; then
    echo "ok       $reference"
  elif [ "$(docker image inspect --format '{{.Id}}' "$tag" 2>/dev/null || true)" = "$id" ]; then
    # Classic (non-containerd) image store: digests are not restored by `docker load`.
    echo "ok (tag) $tag - set the matching *_IMAGE variable in .env to '$tag'"
  else
    echo "MISSING  $reference (expected image $id)" >&2
    status=1
  fi
done < images.txt
exit "$status"
