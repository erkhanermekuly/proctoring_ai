# syntax=docker/dockerfile:1
# Базовый образ закреплён по digest, зависимости — по хэшам (requirements.lock, uv pip compile):
# сборка воспроизводима и не тянет неожиданных версий (ТЗ §26).
ARG PYTHON_IMAGE=python:3.12-slim@sha256:f77ac9e44ae96ef2c90b8053ea08c31f8be030f824196b0ae4db6d462c84e51f
FROM ${PYTHON_IMAGE} AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

WORKDIR /app
COPY requirements.lock ./
RUN pip install --no-cache-dir --require-hashes --only-binary=:all: -r requirements.lock \
    && groupadd --system --gid 10001 app \
    && useradd --system --uid 10001 --gid app --home-dir /app --shell /usr/sbin/nologin app
# Код принадлежит root и только читается процессом приложения.
COPY app ./app
# Модели сверки лица (OpenCV Zoo, контрольные суммы — в app/face_engine.py и MODELS.md).
COPY models ./models
COPY alembic.ini ./
COPY migrations ./migrations

USER app
# 8000 — HTTP API (только за шлюзом), 9100 — внутренние метрики Prometheus (METRICS_PORT).
EXPOSE 8000 9100

# Healthcheck задаётся в compose для каждого сервиса отдельно: этот образ запускает api,
# worker, migrate и bootstrap, и HTTP-проверка API для них неверна.
# Миграции выполняет отдельный одноразовый сервис (`alembic upgrade head`). X-Forwarded-*
# принимаются только от IP шлюза (FORWARDED_ALLOW_IPS); access-лог пишет app.middleware.
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers --forwarded-allow-ips=${FORWARDED_ALLOW_IPS:-127.0.0.1} --no-access-log --no-server-header"]

# Offline speech is installed only in the explicitly selected voice target.
FROM runtime AS voice
USER root
RUN apt-get update && apt-get install -y --no-install-recommends espeak-ng=1.52.0+dfsg-5 \
    && rm -rf /var/lib/apt/lists/*
COPY voice.lock ./
RUN pip install --no-cache-dir --require-hashes --only-binary=:all: -r voice.lock
# Multilingual Whisper, MIT. Recognition stays inside the application container.
ADD --chmod=0444 --checksum=sha256:ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin /opt/whisper-small.bin
# Piper ru_RU-dmitri-medium (CC0 dataset). No outbound requests at runtime.
ARG VOICE_URL=https://huggingface.co/rhasspy/piper-voices/resolve/890beba2eedb4aa016bdea94cd4f8b0b47dfd359/ru/ru_RU/dmitri/medium/ru_RU-dmitri-medium
ADD --chmod=0444 --checksum=sha256:9ed9941bac7373f2ec1be36627e0e71a349a59ca5522d4363fd50701db05193a ${VOICE_URL}.onnx /opt/dmitri.onnx
ADD --chmod=0444 --checksum=sha256:c3741c9c1558fc38e902fd80d39155c32a7d019d7d17e3a43eac66b7bd3fbe09 ${VOICE_URL}.onnx.json /opt/dmitri.onnx.json
USER app

FROM voice AS dev-voice
FROM runtime AS final
