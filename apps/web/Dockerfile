# syntax=docker/dockerfile:1.7
# Web (React/Vite SPA). Контекст сборки — корень монорепозитория (npm workspaces).
# Immutable versioned image (ТЗ §26). Стадия 1: сборка статики; стадия 2: nginx со статикой.
FROM node:18-alpine AS build
WORKDIR /src
ENV CI=true NODE_ENV=development
# Сначала манифесты — для кеша слоёв npm
COPY package.json package-lock.json* ./
COPY apps/web/package.json apps/web/
# workspaces: отсутствующие каталоги npm игнорирует; package.json пакетов копируются целиком ниже
COPY packages ./packages
# npm ci требует package-lock.json; при его отсутствии (ранняя стадия проекта) — npm install
RUN if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi
COPY apps/web ./apps/web
ARG VITE_DEMO_LOGIN=false
ARG VITE_DEMO_PASSWORD=
ARG VITE_DEMO_ADMIN_EMAIL=
ARG VITE_DEMO_ADMIN_PASSWORD=
ENV VITE_DEMO_LOGIN=$VITE_DEMO_LOGIN VITE_DEMO_PASSWORD=$VITE_DEMO_PASSWORD \
    VITE_DEMO_ADMIN_EMAIL=$VITE_DEMO_ADMIN_EMAIL VITE_DEMO_ADMIN_PASSWORD=$VITE_DEMO_ADMIN_PASSWORD
ARG VITE_API_BASE_URL=/api/v1
ARG VITE_WS_BASE_URL=/api/v1/ws
ARG VITE_MODELS_BASE_URL=/models
ARG APP_VERSION=0.1.0
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL VITE_WS_BASE_URL=$VITE_WS_BASE_URL VITE_MODELS_BASE_URL=$VITE_MODELS_BASE_URL VITE_APP_VERSION=$APP_VERSION
RUN set -e; for w in packages/contracts packages/risk-engine packages/client-ai packages/ui; do \
      if [ -f "$w/package.json" ]; then npm run build --if-present --workspace "$w"; fi; \
    done; \
    npm run build --workspace apps/web

FROM nginx:1.27-alpine
LABEL org.opencontainers.image.title="proctoring-web" org.opencontainers.image.source="https://github.com/example/proctoring"
RUN rm -f /etc/nginx/conf.d/default.conf
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /src/apps/web/dist /usr/share/nginx/html
ARG APP_VERSION=0.1.0
RUN printf '{"version":"%s"}\n' "${APP_VERSION:-0.1.0}" > /usr/share/nginx/html/version.json
EXPOSE 80
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -q -O /dev/null http://127.0.0.1:80/healthz || exit 1
