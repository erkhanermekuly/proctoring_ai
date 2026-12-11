# syntax=docker/dockerfile:1.7
FROM python:3.13-slim AS base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.4.30 /uv /usr/local/bin/uv
WORKDIR /srv
COPY packages/risk-engine /srv/packages/risk-engine
COPY packages/contracts /srv/packages/contracts
COPY services/integrations /srv/services/integrations
COPY services/reporting /srv/services/reporting
COPY apps/api /srv/apps/api
COPY apps/worker /srv/apps/worker
WORKDIR /srv/apps/worker
RUN uv sync --no-dev
ENV PATH="/srv/apps/worker/.venv/bin:$PATH" \
    PROCTORING_CONTRACTS_DIR=/srv/packages/contracts \
    RISK_ENGINE_PROFILES=/srv/packages/risk-engine/profiles.json \
    PROCTORING_EVENT_CATALOG=/srv/packages/contracts/events.json
RUN useradd -r -u 10001 proctoring && chown -R proctoring:proctoring /srv
USER proctoring
CMD ["celery", "-A", "worker.celery_app:celery_app", "worker", "-B", "-l", "INFO", "-Q", "celery,media,sync,notifications,risk", "--concurrency=2"]
