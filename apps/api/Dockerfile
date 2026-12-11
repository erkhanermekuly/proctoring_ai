# syntax=docker/dockerfile:1.7
# Immutable versioned image (ТЗ §26): собирать с тегом версии, latest в production запрещён.
FROM python:3.13-slim AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.4.30 /uv /usr/local/bin/uv
WORKDIR /srv

# Монорепозиторий: пакеты-зависимости по путям
COPY packages/risk-engine /srv/packages/risk-engine
COPY packages/contracts /srv/packages/contracts
COPY services/integrations /srv/services/integrations
COPY services/reporting /srv/services/reporting
COPY db/migrations /srv/db/migrations
COPY apps/api /srv/apps/api

WORKDIR /srv/apps/api
RUN uv sync --no-dev --frozen 2>/dev/null || uv sync --no-dev
ENV PATH="/srv/apps/api/.venv/bin:$PATH" \
    PROCTORING_CONTRACTS_DIR=/srv/packages/contracts \
    RISK_ENGINE_PROFILES=/srv/packages/risk-engine/profiles.json \
    PROCTORING_EVENT_CATALOG=/srv/packages/contracts/events.json

RUN useradd -r -u 10001 proctoring && chown -R proctoring:proctoring /srv
USER proctoring
EXPOSE 8000
HEALTHCHECK --interval=15s --timeout=5s --retries=5 CMD curl -fsS http://localhost:8000/api/v1/health || exit 1
COPY --chown=proctoring:proctoring apps/api/entrypoint.sh /srv/apps/api/entrypoint.sh
ENTRYPOINT ["/bin/sh", "/srv/apps/api/entrypoint.sh"]
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers", "--forwarded-allow-ips=*"]
