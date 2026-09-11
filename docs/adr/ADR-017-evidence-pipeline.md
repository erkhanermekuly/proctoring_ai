# ADR-017: Конвейер evidence — клиентский encrypted ring buffer → presigned PUT в MinIO с SSE, fallback backend streaming, object key §21

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §16, §17 (Media), §21, §22, §23, §29 |

## Контекст

ADR-002 определяет *что* записывать; этот ADR — *как* доставить и хранить клип. ТЗ: локальный encrypted ring buffer; SHA-256, codec, duration, size, timestamps для каждого файла; загрузка через presigned URL **или** backend streaming; retry-очередь при offline (§16); object key `tenant/{tenant_id}/exam/{exam_id}/session/{session_id}/{yyyy}/{mm}/{dd}/{incident_id}/{media_id}.{ext}`, buckets evidence/exports/temp/avatars, SSE, lifecycle, опциональный Object Lock, MinIO не открыт напрямую, скачивание по короткоживущим signed URL (§21).

## Решение

### Клиент
1. Ring buffer камеры/микрофона/экрана хранит закодированные сегменты (MediaRecorder, timeslice ~1 с) в памяти/IndexedDB, зашифрованные ключом сессии (WebCrypto AES-GCM), объём ≈ `pre_seconds + post_seconds` + запас. Ключ живёт в памяти вкладки; на диск попадает только шифртекст (`encrypted_client_side = true`).
2. По `evidence_trigger` (ADR-013) клиент собирает клип `[trigger − pre, trigger + post]`, при новых событиях в пределах merge gap продлевает `post`, затем считает SHA-256 и ставит клип в **очередь загрузки** IndexedDB с exponential backoff (1 с → 2 → 4 … ≤ 60 с, jitter) — переживает reconnect и перезагрузку вкладки (§23).

### Сервер: три шага
1. `POST /media/presign` (`PresignIn`: `session_id, media_kind, content_type, ext, incident_id?, client_event_ids[], started_at/ended_at/trigger_at, pre/post_seconds, size_bytes?, sha256?, codec?, duration_ms?`) → создаётся `media_files` со статусом `PENDING`, `object_key` по схеме §21 (`incident_id` или `no-incident`), `retention_until` из правил; ответ `PresignOut`: `upload_mode = presigned | backend_stream`, `upload {url, method: PUT, headers {Content-Type, x-amz-server-side-encryption: AES256}, expires_in = 900}`, `stream_upload_path` (fallback), `bucket`, `object_key`, `server_time`. Rate limit `upload` (60/60). Presigned URL генерируется на `MINIO_PUBLIC_ENDPOINT` (S3 SigV4, path-style).
2. Клиент выполняет `PUT` напрямую в MinIO; если `PUT` невозможен (CSP/прокси корпоративной сети, ошибка CORS, `upload_mode = backend_stream` при `MINIO_PUBLIC_ENDPOINT` не задан) — стримит тело в `stream_upload_path` API, который кладёт объект через `storage.put_bytes` (тот же `object_key`, SSE).
3. `POST /media/{id}/complete` (`CompleteIn`: `sha256, size_bytes, duration_ms, codec, encrypted_client_side, etag?, incident_id?, client_event_ids[]`) → `UPLOADED`; сервер делает `head_object`, сверяет размер/ETag, привязывает клип к инциденту (`incidents.evidence_expected = false`). Worker `verify_pending_uploads` (каждые 60 с) скачивает объект, пересчитывает SHA-256 → `VERIFIED` (`sha256_verified = true`) или `FAILED` (клиент повторяет по retry-очереди; `upload_attempts++`). Переходы — по `states.json.media`.

### Хранение и доступ
- Buckets `evidence | exports | temp | avatars`; SSE-S3 AES256 при `MINIO_SSE_ENABLED` (в production обязательно) в дополнение к клиентскому шифрованию клипа.
- Скачивание/просмотр: `GET /media/{id}/download?mode=view|download` → presigned GET на 120 с (`DownloadOut`), права `evidence:read` / `evidence:download`, каждое обращение аудируется (§16). Для `identity_capture` дополнительно `biometrics:read` (§22).
- Retention: `retention_until`, `legal_hold` (Object Lock/WORM), `keep_confirmed_incidents`; nightly `apply_retention` удаляет объект и помечает `DELETED` (`RetentionResult`).
- Метрики: `evidence_uploads_total`, `evidence_upload_failures`, `minio_capacity_used{bucket}`.

## Причина

Presigned PUT разгружает API (клипы идут прямо в хранилище) и масштабируется с MinIO; backend streaming нужен для сетей, где клиенту недоступен S3-endpoint; двухшаговый `presign → complete` с независимой серверной верификацией SHA-256 даёт целостность доказательства без доверия клиенту; object key §21 позволяет lifecycle по префиксу tenant/exam/дате и быстрое удаление данных студента.

Альтернативы: multipart через API (отклонено — нагрузка на API, лишние копии); WebRTC-запись на сервере (отклонено — нарушает ADR-001/002).

## Последствия

**Положительные:** соответствие §16/§21; целостность и аудит доступа; работа при плохой сети (§23, §29 «evidence содержит контекст до и после»).

**Отрицательные / риски и меры:** окно между `presign` и `complete` может остаться «висячим» `PENDING` — worker переводит просроченные (> TTL) в `FAILED`, retention чистит объекты без строки; клиентское шифрование означает, что сервер должен получить ключ клипа для верификации/просмотра — ключ передаётся в `complete` по TLS и хранится в `meta` только при `encrypted_client_side` (детализация — в реализации Media-сервиса); presigned URL содержит подпись — TTL 120/900 с и `no-store`.

## Ссылки на код

- `apps/api/app/core/storage.py` — `object_key()`, `Storage.presign_put/presign_get/head/get_bytes/put_bytes/delete`, `_sse_args`, `ensure_buckets`.
- `apps/api/app/schemas/media.py` — `PresignIn`, `PresignOut`, `UploadInstructions`, `CompleteIn`, `MediaOut`, `DownloadOut`, `LegalHoldIn`, `RetentionResult`, `EVIDENCE_KINDS`.
- `apps/api/app/models/proctoring.py::MediaFile`, `packages/contracts/states.json::media`.
- `apps/api/app/core/config.py` — `presign_upload_ttl_seconds=900`, `presign_download_ttl_seconds=120`, `minio_sse_enabled`, `rate_limit_upload`.
- `apps/worker/worker/celery_app.py` — `media-verify-pending` (60 с), `retention-cleanup-nightly`; `apps/worker/worker/tasks/media.py`, `retention.py`.
- `apps/api/app/core/metrics.py` — `evidence_uploads_total`, `evidence_upload_failures`, `minio_capacity_used`.
- `docs/architecture/backend-conventions.md` — контракт `app.services.media` (`presign_upload`, `complete_upload`, `presign_download`, `apply_retention`).

## Связанные ADR

ADR-002, ADR-005, ADR-009, ADR-013.
