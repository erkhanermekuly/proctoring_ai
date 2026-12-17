#!/usr/bin/env bash
# Create an env file from .env.example with freshly generated secrets (never overwrites).
#
#   infra/scripts/generate-env.sh [.env]
#
# Every empty "required" secret gets a random value (openssl); everything else keeps the
# production defaults of .env.example. Review the result (COMPOSE_PROJECT_NAME, BOOTSTRAP_*,
# WEB_* ports, TRUSTED_PROXY_CIDRS, backup keys) before the first start. The values are never
# printed.
set -euo pipefail
umask 077
out=${1:-.env}
example=${ENV_EXAMPLE:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/.env.example}
[ -f "$example" ] || { echo "not found: $example" >&2; exit 1; }
[ ! -e "$out" ] || { echo "$out already exists; refusing to overwrite secrets" >&2; exit 1; }
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }
hex() { openssl rand -hex "$1"; }
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    MYSQL_PASSWORD= | MYSQL_ROOT_PASSWORD= | REDIS_PASSWORD= | JWT_SECRET= | SHUFFLE_KEY= | \
      MINIO_ROOT_PASSWORD= | MINIO_SECRET_KEY=)
      printf '%s%s\n' "$line" "$(hex 32)" ;;
    MINIO_ROOT_USER=) printf '%s%s\n' "$line" "$(hex 12)" ;;
    GRAFANA_ADMIN_PASSWORD=) printf '%s%s\n' "$line" "$(hex 16)" ;;
    INTEGRATION_ENCRYPTION_KEY=) printf '%s%s\n' "$line" "$(openssl rand -base64 32 | tr '+/' '-_')" ;;
    MINIO_KMS_SECRET_KEY=) printf '%sproctoring-sse:%s\n' "$line" "$(openssl rand -base64 32)" ;;
    *) printf '%s\n' "$line" ;;
  esac
done < "$example" > "$out"
chmod 600 "$out"
echo "created $out (mode 600) with generated secrets" >&2
