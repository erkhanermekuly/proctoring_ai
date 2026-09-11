#!/bin/sh
set -e
cd /srv/apps/api
if [ "${RUN_MIGRATIONS:-true}" = "true" ]; then
  echo "[entrypoint] alembic upgrade head"
  alembic upgrade head
fi
if [ "${RUN_BOOTSTRAP:-true}" = "true" ]; then
  echo "[entrypoint] bootstrap"
  python -m app.bootstrap || echo "[entrypoint] bootstrap failed (continuing)"
fi
exec "$@"
