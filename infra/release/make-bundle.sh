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
umask 077
out=${1:?usage: $0 OUTPUT_DIR [ENV_FILE]}
env_file=${2:-.env}
[ -f "$env_file" ] || { echo "env file not found: $env_file" >&2; exit 1; }
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
version=$(awk -F= '$1 == "APP_VERSION" { print $2 }' "$env_file")
version=${version:-0.1.0}
[[ "$version" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || { echo "Invalid APP_VERSION" >&2; exit 1; }
revision=$(git -C "$repo" rev-parse --verify HEAD)
if [[ -n $(git -C "$repo" status --porcelain --untracked-files=normal) ]]; then
  echo "Use a clean checkout of the reviewed revision" >&2
  exit 1
fi
mkdir -p "$out"
if [[ -n $(find "$out" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
  echo "Bundle directory must be empty" >&2
  exit 1
fi
# Build from exactly the files delivered. Never walk the deployment working tree.
source_archive="proctoring-src-$version.tar.gz"
git -C "$repo" archive --format=tar.gz --output="$(realpath "$out")/$source_archive" "$revision"
stage=$(mktemp -d)
trap 'python3 -I -c "import shutil, sys; shutil.rmtree(sys.argv[1])" "$stage"' EXIT
tar -xpzf "$out/$source_archive" -C "$stage"
compose=(docker compose --env-file "$(realpath "$env_file")" -f "$stage/infra/docker/compose.yml"
  --profile tools --profile monitoring --profile bootstrap)

echo "building images from source ..." >&2
"${compose[@]}" build api web minio minio-init backup-tools >&2
echo "pulling pinned third-party images ..." >&2
"${compose[@]}" pull --ignore-buildable mysql redis prometheus alertmanager grafana node-exporter >&2

image_list=$("${compose[@]}" config --images | sort -u)
mapfile -t images <<< "$image_list"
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

(cd "$out" && sha256sum "$archive" "$source_archive" images.txt > SHA256SUMS)
echo "bundle ready: $out ($(du -sh "$out" | cut -f1))" >&2
