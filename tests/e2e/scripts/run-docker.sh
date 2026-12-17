#!/usr/bin/env bash
# Runs the Playwright suite in the official image (1.55.1) against a TLS stack.
#
#   E2E_SECRETS_DIR  directory with `admin-pass` (bootstrap administrator password) and
#                    `certs/ca.crt` (dev CA of the gateway); mounted read-only at /e2e-secrets
#   E2E_BASE_URL     default https://localhost:19443 (compose project proctoring-e2e)
#   E2E_HTTP_URL     plain-HTTP entry expected to redirect to HTTPS (default http://127.0.0.1:19080)
#   E2E_EXTRA_ENV    extra `-e NAME=value` flags for docker run (e.g. E2E_REUSE_WORLD=1)
#
# Arguments are passed to `npx playwright test` (spec files, --grep, --project …).
# The dev CA is trusted by Chromium through an NSS db (tests/e2e/.nssdb → $HOME/.pki/nssdb),
# created on the first run by scripts/make-nssdb.sh; Node trusts it via NODE_EXTRA_CA_CERTS.
set -euo pipefail
E2E="$(cd "$(dirname "$0")/.." && pwd)"
ROOT="$(cd "$E2E/../.." && pwd)"
SECRETS="$(cd "${E2E_SECRETS_DIR:?set E2E_SECRETS_DIR (admin-pass + certs/ca.crt)}" && pwd)"
[ -f "$E2E/.nssdb/cert9.db" ] || "$E2E/scripts/make-nssdb.sh" "$SECRETS/certs/ca.crt"
# shellcheck disable=SC2086
exec docker run --rm --network host --shm-size=2g --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e npm_config_cache=/tmp/.npm -e CI=1 \
  -e E2E_BASE_URL="${E2E_BASE_URL:-https://localhost:19443}" \
  -e E2E_HTTP_URL="${E2E_HTTP_URL:-http://127.0.0.1:19080}" \
  -e E2E_ADMIN_PASSWORD_FILE=/e2e-secrets/admin-pass \
  -e NODE_EXTRA_CA_CERTS=/e2e-secrets/certs/ca.crt \
  ${E2E_EXTRA_ENV:-} \
  -v "$ROOT":/work -v "$SECRETS":/e2e-secrets:ro -v "$E2E/.nssdb":/tmp/.pki/nssdb \
  -w /work/tests/e2e \
  mcr.microsoft.com/playwright:v1.55.1-noble@sha256:2f29369043d81d6d69a815ceb80760f55e85f5020371ad06a4d996f18503ad1c npx playwright test "$@"
