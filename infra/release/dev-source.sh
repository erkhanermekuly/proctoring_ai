#!/usr/bin/env bash
# Package only build inputs from this working tree. No runtime volumes or site settings.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
mkdir -p .ops/dev
name=dev-source-$(date -u +%Y%m%dT%H%M%SZ).tar.gz
tar --exclude=__pycache__ --exclude='*.pyc' --exclude='.env' --exclude='*.key' \
  -czf ".ops/dev/$name" .env.example docs/operations/dev-prod.md \
  infra/scripts/{check-dev.py,dev.sh,init-dev-ad.sh,fetch-llm-model.sh,first-dev.sh,generate-env.sh} \
  infra/docker/{compose.yml,compose.dev.yml,compose.dev-lan.yml,compose.dev-ad.yml,dev_login.py,dev-ad,minio/Dockerfile,minio/minio-init.sh,mysql/initdb.d/10-proctoring-grants.sh} \
  apps/api/{.dockerignore,Dockerfile,requirements.lock,voice.lock,alembic.ini,app,migrations,models/face} \
  apps/web/{.dockerignore,Dockerfile,package.json,package-lock.json,index.html,tsconfig*.json,vite.config.ts,nginx.conf,nginx,public,src}
cd .ops/dev
sha256sum "$name" > "$name.sha256"
sha256sum -c "$name.sha256"
