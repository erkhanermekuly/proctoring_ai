#!/bin/bash
# Runtime MySQL account with DML privileges only (SELECT, INSERT, UPDATE, DELETE).
#
# Runs automatically on the FIRST start of an empty data directory (docker-entrypoint-initdb.d).
# Idempotent: for an existing deployment (the account used to have ALL PRIVILEGES) run it once:
#   docker compose --env-file .env -f infra/docker/compose.yml exec -T mysql \
#     /docker-entrypoint-initdb.d/10-proctoring-grants.sh
# Schema changes (DDL, audit-immutability triggers) are applied by the `migrate` service with the
# root account; the application therefore cannot drop tables or the audit triggers.
# The password is sent to the server on stdin, never on a command line.
(
  set -euo pipefail
  user=${PROCTORING_DB_USER:?PROCTORING_DB_USER is required}
  password=${PROCTORING_DB_PASSWORD:?PROCTORING_DB_PASSWORD is required}
  database=${MYSQL_DATABASE:?MYSQL_DATABASE is required}
  [[ $user =~ ^[A-Za-z0-9_]{1,32}$ ]] || { echo "invalid PROCTORING_DB_USER" >&2; exit 1; }
  [[ $database =~ ^[A-Za-z0-9_]{1,64}$ ]] || { echo "invalid MYSQL_DATABASE" >&2; exit 1; }
  [ "$user" != "root" ] || { echo "the runtime account must not be root" >&2; exit 1; }
  # SQL string literal: escape backslashes and single quotes.
  literal=${password//\\/\\\\}
  literal=${literal//\'/\'\'}
  export MYSQL_PWD="${MYSQL_ROOT_PASSWORD:?MYSQL_ROOT_PASSWORD is required}"
  mysql --protocol=socket --user=root --batch <<SQL
CREATE USER IF NOT EXISTS '${user}'@'%' IDENTIFIED BY '${literal}';
ALTER USER '${user}'@'%' IDENTIFIED BY '${literal}';
REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${user}'@'%';
GRANT SELECT, INSERT, UPDATE, DELETE ON \`${database}\`.* TO '${user}'@'%';
SQL
  echo "10-proctoring-grants: '${user}'@'%' has SELECT, INSERT, UPDATE, DELETE on ${database}.*"
)
