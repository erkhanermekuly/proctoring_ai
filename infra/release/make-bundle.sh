#!/usr/bin/env bash
# Build an offline delivery bundle (ТЗ §32): every image of the stack as one `docker save` archive,
# the image list with IDs/digests, the source tree and SHA-256 checksums.
#
#   infra/release/make-bundle.sh OUTPUT_DIR [ENV_FILE]      (ENV_FILE default: .env)
#
# Run on a connected build host from the repository root. The images are built from source
# (api, web, minio, mc, backup-tools) or pulled by digest (mysql, redis, monitoring) first.
# On the air-gapped host: infra/release/load-bundle.sh BUNDLE_DIR, then start with
# `-f infra/docker/compose.yml -f infra/docker/compose.offline.yml` (no build, no pull).
set -euo pipefail
umask 022
out=${1:?usage: $0 OUTPUT_DIR [ENV_FILE]}
env_file=${2:-.env}
[ -f "$env_file" ] || { echo "env file not found: $env_file" >&2; exit 1; }
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
compose=(docker compose --env-file "$env_file" -f "$repo/infra/docker/compose.yml"
  --profile tools --profile monitoring --profile bootstrap)
version=$(awk -F= '$1 == "APP_VERSION" { print $2 }' "$env_file")
version=${version:-0.1.0}
mkdir -p "$out"

echo "building images from source ..." >&2
"${compose[@]}" build api web minio minio-init backup-tools >&2
echo "pulling pinned third-party images ..." >&2
"${compose[@]}" pull --ignore-buildable mysql redis prometheus alertmanager grafana node-exporter >&2

mapfile -t images < <("${compose[@]}" config --images | sort -u)
# `docker save` of a digest-only reference records no tag, so after `docker load` the pinned
# reference could not be resolved. Save by tag (retagged to the pinned digest) and record both.
saved=()
: > "$out/images.txt"
for image in "${images[@]}"; do
  tag=${image%@sha256:*}
  if [ "$tag" != "$image" ]; then
    docker tag "$image" "$tag"
  fi
  id=$(docker image inspect --format '{{.Id}}' "$image")
  printf '%s\t%s\t%s\n' "$image" "$tag" "$id" >> "$out/images.txt"
  saved+=("$tag")
done
archive="proctoring-images-$version.tar.gz"
echo "saving ${#saved[@]} images to $out/$archive ..." >&2
docker save "${saved[@]}" | gzip -6 > "$out/$archive"

source_archive="proctoring-src-$version.tar.gz"
tar -C "$repo" -czf "$out/$source_archive" \
  --exclude=./.env --exclude='./.env.*.local' --exclude=node_modules --exclude=.venv \
  --exclude=dist --exclude=__pycache__ --exclude=./infra/tls/certs --exclude=./tests/e2e/artifacts \
  --exclude=.pytest_cache --exclude=.ruff_cache .
(cd "$out" && sha256sum "$archive" "$source_archive" images.txt > SHA256SUMS)
echo "bundle ready: $out ($(du -sh "$out" | cut -f1))" >&2
