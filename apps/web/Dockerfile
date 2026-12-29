# syntax=docker/dockerfile:1
# Базовые образы закреплены по digest (ТЗ §26: неизменяемые версии); обновлять осознанно.
ARG NODE_IMAGE=node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.28-alpine@sha256:7377697a821c131a924a7105fafbe7414db4e9fcc77a6f08f776f33f141ec3f8

FROM ${NODE_IMAGE} AS build
# Организация страницы входа: задана — поля «Организация» нет; пустая — поле есть (src/lib/organization.ts).
ARG VITE_ORGANIZATION=university
ENV VITE_ORGANIZATION=${VITE_ORGANIZATION}
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG VITE_DEV_INSTANCE=false
ARG VITE_DEV_MONITOR_USER_ID
ARG VITE_DEV_MONITOR_EXAM_IDS
ARG VITE_ADMIN_CONTROLS=false
ARG VITE_STUDY_RELEASE=false
ARG VITE_POST_TEST=false
ENV VITE_POST_TEST=${VITE_POST_TEST}
RUN VITE_DEV_INSTANCE="$VITE_DEV_INSTANCE" npm run build

# Непривилегированный nginx: процесс от пользователя nginx (uid 101), порты 8080 и 8443.
# Конфигурация: http-контекст (nginx.conf), общие location (nginx/app.conf), server-блоки TLS
# или plain генерирует 40-proctoring-gateway.sh при старте (WEB_TLS, TRUSTED_PROXY_CIDRS).
FROM ${NGINX_IMAGE}
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY nginx/app.conf nginx/proxy_params.conf nginx/tls_params.conf /etc/nginx/proctoring/
COPY --chmod=0755 nginx/40-proctoring-gateway.sh /docker-entrypoint.d/40-proctoring-gateway.sh
ENV WEB_TLS=on \
    WEB_PUBLIC_HTTPS_PORT=443 \
    TRUSTED_PROXY_CIDRS=""
EXPOSE 8080 8443
