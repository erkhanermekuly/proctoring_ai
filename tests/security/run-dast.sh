#!/usr/bin/env bash
# DAST (ТЗ §29 «Security: DAST»): OWASP ZAP baseline + API scan по OpenAPI против пилота.
#   TARGET=http://localhost:8080 bash tests/security/run-dast.sh
# Результаты: tests/security/reports/zap-baseline.html|json, zap-api.html. Exit ≠ 0 при FAIL-правилах из zap-baseline.conf.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${TARGET:-http://localhost:8080}"
ZAP_IMAGE="${ZAP_IMAGE:-ghcr.io/zaproxy/zaproxy:2.15.0}"
REPORTS="$HERE/reports"; mkdir -p "$REPORTS"
OPENAPI_URL="${OPENAPI_URL:-$TARGET/api/v1/openapi.json}"

echo "[dast] target $TARGET"
curl -fsS "$TARGET/api/v1/health" >/dev/null || { echo "target недоступен"; exit 1; }

# 1) Baseline (passive) — SPA + API
docker run --rm --network host -v "$HERE:/zap/wrk:rw" -u "$(id -u)" "$ZAP_IMAGE" zap-baseline.py \
  -t "$TARGET" -c zap-baseline.conf -I -j -a \
  -r reports/zap-baseline.html -J reports/zap-baseline.json -z "-config api.disablekey=true" || BASELINE_RC=$?
BASELINE_RC=${BASELINE_RC:-0}

# 2) API scan (active, по OpenAPI; в production API выключает /openapi.json — используйте docs/api/openapi.json)
if curl -fsS "$OPENAPI_URL" -o "$HERE/reports/openapi.json" 2>/dev/null; then
  docker run --rm --network host -v "$HERE:/zap/wrk:rw" -u "$(id -u)" "$ZAP_IMAGE" zap-api-scan.py \
    -t /zap/wrk/reports/openapi.json -f openapi -c zap-baseline.conf -I -r reports/zap-api.html -J reports/zap-api.json \
    -z "-config replacer.full_list(0).description=auth -config replacer.full_list(0).enabled=true -config replacer.full_list(0).matchtype=REQ_HEADER -config replacer.full_list(0).matchstr=Authorization -config replacer.full_list(0).replacement=Bearer\ ${ZAP_TOKEN:-}" || API_RC=$?
fi
API_RC=${API_RC:-0}

# 3) Заголовки безопасности (быстрая проверка без ZAP)
bash "$HERE/headers-check.sh" "$TARGET" || HDR_RC=$?
HDR_RC=${HDR_RC:-0}

echo "[dast] baseline rc=$BASELINE_RC api rc=$API_RC headers rc=$HDR_RC → $REPORTS"
[ "$BASELINE_RC" -le 1 ] && [ "$API_RC" -le 1 ] && [ "$HDR_RC" -eq 0 ]   # rc=1 у ZAP означает WARN, 2 — FAIL
