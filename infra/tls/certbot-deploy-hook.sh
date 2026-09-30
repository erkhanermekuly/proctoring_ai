#!/bin/sh
# certbot --deploy-hook: install a renewed Let's Encrypt certificate for the web gateway and
# reload nginx without downtime (docs/operations/tls.md, option 2). Runs as root (certbot).
#   PROCTORING_DIR   repository/installation directory (default /opt/proctoring)
#   PROCTORING_ENV   env file (default $PROCTORING_DIR/.env)
set -eu
dir=${PROCTORING_DIR:-/opt/proctoring}
env_file=${PROCTORING_ENV:-$dir/.env}
certs=$dir/infra/tls/certs
: "${RENEWED_LINEAGE:?run from certbot --deploy-hook}"
mkdir -p "$certs"
install -m 0644 "$RENEWED_LINEAGE/fullchain.pem" "$certs/tls.crt"
# nginx-unprivileged runs as uid/gid 101 and must read the key; nobody else may.
install -m 0400 -o 101 -g 101 "$RENEWED_LINEAGE/privkey.pem" "$certs/tls.key"
docker compose --env-file "$env_file" -f "$dir/infra/docker/compose.yml" exec -T web nginx -s reload
echo "gateway certificate installed from $RENEWED_LINEAGE and nginx reloaded"
