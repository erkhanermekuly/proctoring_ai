#!/usr/bin/env bash
# Creates an NSS certificate database that trusts the stack's dev CA, for Chromium in the
# Playwright container (Chromium on Linux reads $HOME/.pki/nssdb).
#
#   usage: tests/e2e/scripts/make-nssdb.sh /path/to/ca.crt [out-dir]
#
# The Playwright image has no certutil, so a throw-away root container installs libnss3-tools.
# Output (default tests/e2e/.nssdb, gitignored) is owned by uid 1000 and mounted by the runner at
# /tmp/.pki/nssdb (HOME=/tmp).
set -euo pipefail
CA_FILE="${1:?path to the CA certificate (PEM)}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${2:-$HERE/.nssdb}"
CA_DIR="$(cd "$(dirname "$CA_FILE")" && pwd)"
CA_NAME="$(basename "$CA_FILE")"
mkdir -p "$OUT"
docker run --rm --user root \
  -v "$CA_DIR":/ca:ro -v "$OUT":/nssdb \
  mcr.microsoft.com/playwright:v1.47.2-jammy bash -c "
    set -e
    apt-get update -qq >/dev/null && apt-get install -y -qq libnss3-tools >/dev/null
    rm -f /nssdb/cert9.db /nssdb/key4.db /nssdb/pkcs11.txt
    certutil -N -d sql:/nssdb --empty-password
    certutil -A -d sql:/nssdb -n proctoring-e2e-dev-ca -t 'C,,' -i /ca/$CA_NAME
    certutil -L -d sql:/nssdb
    chown -R 1000:1000 /nssdb"
echo "NSS db with the dev CA: $OUT"
