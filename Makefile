SHELL := /bin/bash
COMPOSE := docker compose --env-file .env -f infra/docker/compose.yml

.PHONY: help setup api-venv web-install up down logs ps migrate seed test test-api test-web lint openapi k6 backup dev-cert

help:
	@grep -E '^[a-zA-Z_-]+:.*?## ' Makefile | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

setup: api-venv web-install ## Установить зависимости API и web

api-venv: ## Создать venv и установить зависимости API (uv)
	cd apps/api && uv sync --all-extras

web-install: ## Установить npm-зависимости (workspaces)
	npm install

dev-cert: ## Самоподписанный сертификат для стенда разработки (нужен для getUserMedia по https)
	scripts/gen-dev-cert.sh $(HOSTS)

up: dev-cert ## Поднять пилотный стек (Docker Compose)
	$(COMPOSE) up -d --build

down: ## Остановить стек
	$(COMPOSE) down

logs: ## Логи стека
	$(COMPOSE) logs -f --tail=200

ps: ## Статус контейнеров
	$(COMPOSE) ps

migrate: ## Применить миграции Alembic
	$(COMPOSE) exec api alembic upgrade head

seed: ## Bootstrap организации/администратора и demo-данных
	$(COMPOSE) exec api python -m app.bootstrap

test: test-api test-web ## Все unit-тесты

test-api: ## Pytest бэкенда (SQLite in-memory)
	cd apps/api && uv run pytest -q

test-web: ## Vitest фронтенда и пакетов
	npm test --workspaces --if-present

lint: ## Линтеры
	cd apps/api && uv run ruff check . && cd ../.. && npm run lint --workspaces --if-present

openapi: ## Экспорт OpenAPI спецификации в docs/api/openapi.json
	cd apps/api && uv run python -m app.tools.export_openapi ../../docs/api/openapi.json

k6: ## Нагрузочный сценарий k6 REST (PROFILE=500 по умолчанию; см. tests/load/k6/README.md)
	docker run --rm -i --network host -v "$(PWD)/tests/load/k6:/scripts:ro" grafana/k6 run -e BASE_URL=http://localhost:8080 -e PROFILE=$${PROFILE:-500} /scripts/exam-flow.js

backup: ## Резервная копия MySQL + MinIO
	bash infra/docker/backup/backup.sh

# --- infra / operations (infra/**, tests/load, tests/security) ---
.PHONY: up-monitoring down-monitoring models-sync compose-config helm-lint k6-ws restore-test dast headers-check

up-monitoring: ## Поднять стек с профилем monitoring (Prometheus/Grafana/Loki/exporters)
	$(COMPOSE) --profile monitoring up -d

down-monitoring: ## Остановить сервисы профиля monitoring
	$(COMPOSE) --profile monitoring stop prometheus grafana loki promtail mysqld-exporter redis-exporter node-exporter

models-sync: ## Скопировать модели client-ai (packages/client-ai/models) в volume models (/models/ на gateway)
	@test -d packages/client-ai/models || { echo "packages/client-ai/models не найден"; exit 1; }
	$(COMPOSE) cp packages/client-ai/models/. gateway:/srv/models/

compose-config: ## Проверить compose.yml (все профили)
	@cp .env.example .env.ci && docker compose --env-file .env.ci -f infra/docker/compose.yml --profile monitoring --profile dev config -q; rc=$$?; rm -f .env.ci; exit $$rc

helm-lint: ## helm lint всех профилей чарта
	helm lint infra/helm/proctoring && helm lint infra/helm/proctoring -f infra/helm/proctoring/values-medium.yaml && helm lint infra/helm/proctoring -f infra/helm/proctoring/values-large.yaml

k6-ws: ## Нагрузочный сценарий k6 WebSocket (PROFILE=500 по умолчанию)
	docker run --rm -i --network host -v "$(PWD)/tests/load/k6:/scripts:ro" grafana/k6 run -e BASE_URL=http://localhost:8080 -e PROFILE=$${PROFILE:-500} /scripts/ws-load.js

restore-test: ## Restore test последнего дампа во временном MySQL
	bash infra/docker/backup/restore-test.sh

dast: ## OWASP ZAP baseline + API scan против пилота
	TARGET=http://localhost:8080 bash tests/security/run-dast.sh

headers-check: ## Проверка security headers gateway
	bash tests/security/headers-check.sh http://localhost:8080
