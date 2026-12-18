#!/usr/bin/env bash
# Developer stack only. Never load the deployment .env or inherit Compose overrides.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
project=kazutb-proctoring-dev
file=.env.dev.local
clean=(env -i "PATH=$PATH" "HOME=$HOME")
compose=("${clean[@]}" docker compose -p "$project" --env-file "$file"
  -f infra/docker/compose.yml -f infra/docker/compose.dev.yml)
build_services=(api web)
if [[ -f .ops/dev-ad/lab.env ]]; then
  [[ $(stat -c %a .ops/dev-ad/lab.env) == 600 && ! -L .ops/dev-ad/lab.env ]] || exit 1
  compose+=(--env-file .ops/dev-ad/lab.env -f infra/docker/compose.dev-ad.yml)
  build_services+=(directory)
fi
ready=(curl -fsS --noproxy '*' --max-time 10)
if [[ -f .ops/lan/enabled ]]; then
  compose+=(-f infra/docker/compose.dev-lan.yml)
  ready+=(--cacert .ops/lan/certs/ca.crt https://192.0.2.26:18090/api/v1/ready)
else
  ready+=(http://127.0.0.1:18090/api/v1/ready)
fi
case ${1:-} in
  check|status|ready) ;;
  *)
    prod=$("${clean[@]}" docker ps -aq --filter label=com.docker.compose.project=kazutb-proctoring-main)
    if [[ -n "$prod" && $(pwd -P) != "$HOME/proctoring-dev" ]]; then
      echo "Use the isolated checkout at ~/proctoring-dev" >&2
      exit 1
    fi
    [[ ! -e .env && ! -L .env ]] || { echo "Unexpected deployment .env in DEV" >&2; exit 1; }
    ;;
esac
if [[ ${1:-} == init ]]; then
  tmp=$(mktemp -d ./.dev-init.XXXXXXXX)
  trap 'rm -f "$tmp/config"; rmdir "$tmp"' EXIT
  "${clean[@]}" bash infra/scripts/generate-env.sh "$tmp/config"
  sed -i \
    -e "s/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=$project/" \
    -e 's/^APP_VERSION=.*/APP_VERSION=dev/' \
    -e 's/^API_IMAGE=.*/API_IMAGE=kazutb-dev-api/' \
    -e 's/^WEB_IMAGE=.*/WEB_IMAGE=kazutb-dev-web/' \
    -e 's/^MINIO_IMAGE=proctoring-/MINIO_IMAGE=kazutb-dev-/' \
    -e 's/^MC_IMAGE=proctoring-/MC_IMAGE=kazutb-dev-/' \
    -e 's/^MYSQL_INNODB_BUFFER_POOL_SIZE=.*/MYSQL_INNODB_BUFFER_POOL_SIZE=128M/' \
    -e 's/^MYSQL_MAX_CONNECTIONS=.*/MYSQL_MAX_CONNECTIONS=60/' \
    -e 's/^MYSQL_BINLOG_EXPIRE_SECONDS=.*/MYSQL_BINLOG_EXPIRE_SECONDS=86400/' \
    -e 's/^REDIS_MAXMEMORY=.*/REDIS_MAXMEMORY=64mb/' \
    -e 's/^DB_POOL_SIZE=.*/DB_POOL_SIZE=4/' \
    -e 's/^DB_MAX_OVERFLOW=.*/DB_MAX_OVERFLOW=4/' \
    -e 's/^FACE_ANALYSIS_CONCURRENCY=.*/FACE_ANALYSIS_CONCURRENCY=1/' \
    -e 's/^EVIDENCE_SESSION_MAX_BYTES=.*/EVIDENCE_SESSION_MAX_BYTES=268435456/' \
    -e 's/^APP_NAME=.*/APP_NAME=Proctoring DEV/' \
    -e 's/^APP_ENV=.*/APP_ENV=development/' \
    -e 's/^WEB_TLS=.*/WEB_TLS=off/' \
    -e 's/^WEB_HTTP_PUBLISH=.*/WEB_HTTP_PUBLISH=127.0.0.1:18090/' \
    -e 's/^WEB_HTTPS_PUBLISH=.*/WEB_HTTPS_PUBLISH=127.0.0.1:18490/' \
    -e 's/^COOKIE_SECURE=.*/COOKIE_SECURE=false/' \
    -e 's/^JWT_ISSUER=.*/JWT_ISSUER=kazutb-dev/' \
    -e 's/^REFRESH_COOKIE_NAME=.*/REFRESH_COOKIE_NAME=kazutb_dev_refresh/' \
    -e 's/^MFA_ISSUER=.*/MFA_ISSUER=Proctoring DEV/' \
    -e 's/^MYSQL_DATABASE=.*/MYSQL_DATABASE=proctoring_dev/' \
    -e 's/^MINIO_EVIDENCE_BUCKET=.*/MINIO_EVIDENCE_BUCKET=proctoring-dev-evidence/' \
    -e 's/^INTEGRATION_ALLOW_PRIVATE_NETWORKS=.*/INTEGRATION_ALLOW_PRIVATE_NETWORKS=false/' \
    -e 's/^BOOTSTRAP_ORGANIZATION_NAME=.*/BOOTSTRAP_ORGANIZATION_NAME=University DEV/' \
    -e 's/^BOOTSTRAP_ADMIN_EMAIL=.*/BOOTSTRAP_ADMIN_EMAIL=admin@dev.example.edu/' \
    -e '/^PROCTORING_.*SUBNET=/s/172\.28\./172.30./' \
    -e 's/^WEB_IPV4_ADDRESS=.*/WEB_IPV4_ADDRESS=172.30.0.10/' "$tmp/config"
  printf '\nDEV_QUICK_LOGIN_KEY=%s\n' "$(openssl rand -hex 32)" >> "$tmp/config"
  ln "$tmp/config" "$file" || exit 1
  echo "Created $file"
fi
[[ -f "$file" && ! -L "$file" && $(stat -c %a "$file") == 600 ]] || { echo "Run dev.sh init or check permissions" >&2; exit 1; }
"${compose[@]}" --profile bootstrap config --format json | python3 -I infra/scripts/check-dev.py
# A healthy API alone does not mean the exam editor can generate questions.
check_dev_services() {
  if [[ -f .ops/dev-ad/lab.env ]]; then
    "${compose[@]}" exec -T api python -c '
from app.ad_auth import find_students
from app.config import get_settings
cfg = get_settings()
if cfg.ad_host != "dc.ad.dev.example.edu" or "student01" not in find_students(["student01"], cfg):
    raise SystemExit("DEV directory unavailable")
'
  fi
  "${compose[@]}" exec -T api python -c '
from app.config import get_settings
if get_settings().ai_questions_base_url != "http://llm:8080/v1":
    raise SystemExit("Exam generation disabled in DEV API")
'
  "${compose[@]}" exec -T question-ai python -c '
import httpx
from app.config import get_settings
cfg = get_settings()
if cfg.ai_questions_base_url != "http://llm:8080/v1":
    raise SystemExit("Unexpected DEV model endpoint")
models = httpx.get(cfg.ai_questions_base_url + "/models", timeout=5, trust_env=False)
if cfg.ai_questions_model not in {m["id"] for m in models.raise_for_status().json()["data"]}:
    raise SystemExit("DEV question model unavailable")
'
}
case ${1:-} in
  init|check) ;;
  build)
    bash infra/scripts/fetch-llm-model.sh
    "${compose[@]}" build "${build_services[@]}"
    for service in minio minio-init; do
      image=$("${compose[@]}" config --format json | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["services"][sys.argv[1]]["image"])' "$service")
      if ! "${clean[@]}" docker image inspect "$image" >/dev/null 2>&1; then
        "${compose[@]}" build "$service"
      fi
    done ;;
  up|update)
    bash infra/scripts/fetch-llm-model.sh
    if [[ $1 == update ]]; then
      "${compose[@]}" build "${build_services[@]}"
    fi
    "${compose[@]}" up -d --no-build --wait --wait-timeout 240 web worker llm question-ai
    "${ready[@]}" --retry 5 --retry-delay 2
    check_dev_services ;;
  bootstrap)
    read -rsp 'DEV admin password: ' BOOTSTRAP_ADMIN_PASSWORD
    echo
    printf '%s\n' "$BOOTSTRAP_ADMIN_PASSWORD" | "${compose[@]}" run --rm -T --no-deps bootstrap \
      sh -ec 'read -r BOOTSTRAP_ADMIN_PASSWORD; export BOOTSTRAP_ADMIN_PASSWORD; exec python -m app.bootstrap'
    "${compose[@]}" exec -T api python /app/dev_login.py ;;
  status) "${compose[@]}" ps -a ;;
  ready) "${ready[@]}"
    check_dev_services ;;
  stop) "${compose[@]}" stop ;;
  *) echo "Usage: $0 init|check|build|up|update|bootstrap|status|ready|stop" >&2; exit 2 ;;
esac
