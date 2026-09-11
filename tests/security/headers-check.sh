#!/usr/bin/env bash
# Проверка security headers (ТЗ §22: CSP, HSTS, frame-ancestors, X-Content-Type-Options) на SPA и API.
#   bash tests/security/headers-check.sh http://localhost:8080
set -uo pipefail
TARGET="${1:-${TARGET:-http://localhost:8080}}"
rc=0
check() { # url header regex required(1/0)
  local url="$1" hdr="$2" re="$3" required="${4:-1}"
  local val; val=$(curl -fsSI -m 10 "$url" | tr -d '\r' | grep -i "^$hdr:" | head -n1 | cut -d: -f2- | sed 's/^ *//')
  if [ -z "$val" ]; then
    if [ "$required" = 1 ]; then echo "FAIL  $hdr отсутствует ($url)"; rc=1; else echo "WARN  $hdr отсутствует ($url)"; fi
  elif ! echo "$val" | grep -Eqi "$re"; then
    echo "FAIL  $hdr = '$val' не соответствует /$re/ ($url)"; rc=1
  else
    echo "ok    $hdr ($url)"
  fi
}
for url in "$TARGET/" "$TARGET/api/v1/health"; do
  check "$url" "X-Content-Type-Options" "nosniff"
  check "$url" "X-Frame-Options" "DENY|SAMEORIGIN"
  check "$url" "Referrer-Policy" "strict-origin|no-referrer"
  check "$url" "Permissions-Policy" "camera=|geolocation=" 0
  check "$url" "Cross-Origin-Opener-Policy" "same-origin" 0
done
check "$TARGET/" "Content-Security-Policy" "frame-ancestors 'none'|frame-ancestors"
check "$TARGET/api/v1/health" "Content-Security-Policy" "default-src 'self'"
case "$TARGET" in https://*) check "$TARGET/" "Strict-Transport-Security" "max-age=[0-9]{7,}" ;; *) echo "skip  HSTS (не https)";; esac
# /metrics не должен быть доступен снаружи
code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 "$TARGET/metrics")
if [ "$code" = "200" ]; then echo "FAIL  /metrics доступен снаружи ($code)"; rc=1; else echo "ok    /metrics закрыт ($code)"; fi
# Server header без версии
srv=$(curl -fsSI -m 10 "$TARGET/" | tr -d '\r' | grep -i '^server:' | cut -d: -f2- | sed 's/^ *//')
echo "$srv" | grep -Eq '[0-9]+\.[0-9]+' && { echo "WARN  Server header раскрывает версию: $srv"; }
# CORS: произвольный origin не должен отражаться
acao=$(curl -fsSI -m 10 -H "Origin: https://evil.example" "$TARGET/api/v1/health" | tr -d '\r' | grep -i '^access-control-allow-origin:' | cut -d: -f2- | sed 's/^ *//')
if [ "$acao" = "https://evil.example" ] || [ "$acao" = "*" ]; then echo "FAIL  CORS отражает произвольный Origin ($acao)"; rc=1; else echo "ok    CORS ($acao)"; fi
exit $rc
