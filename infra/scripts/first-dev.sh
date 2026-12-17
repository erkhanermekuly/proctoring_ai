#!/usr/bin/env bash
# Run from the isolated DEV checkout. dev.sh enforces the project and directory guards.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

unset DOCKER_HOST DOCKER_CONTEXT
systemctl is-enabled --quiet docker
systemctl is-active --quiet docker
version=$(docker compose version --short)
if [[ $(printf '%s\n' 2.24.4 "${version#v}" | sort -V | head -1) != 2.24.4 ]]; then
  echo "Docker Compose 2.24.4 or newer required" >&2
  exit 1
fi
dev=infra/scripts/dev.sh
if [[ ! -f .env.dev.local ]]; then
  if [[ -n $(docker volume ls -q --filter label=com.docker.compose.project=kazutb-proctoring-dev) ]]; then
    echo "DEV volumes already exist. Restore the matching environment file first." >&2
    exit 1
  fi
  "$dev" init
fi
"$dev" check
"$dev" build
"$dev" up
secret_dir="$HOME/.config/kazutb-proctor-dev"
install -d -m 700 "$secret_dir"
password="$secret_dir/initial-password"
if [[ ! -f "$secret_dir/bootstrapped" ]]; then
  if [[ ! -e "$password" ]]; then
    (set -C; openssl rand -hex 24 > "$password")
  fi
  [[ -s "$password" && ! -L "$password" && $(stat -c %a "$password") == 600 ]]
  "$dev" bootstrap < "$password"
  touch "$secret_dir/bootstrapped"
  echo "Change the initial DEV admin password at first sign-in, then remove $password"
fi
"$dev" status
"$dev" ready
