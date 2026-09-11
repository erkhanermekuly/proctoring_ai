# ADR-005: MySQL для транзакционных данных, MinIO для бинарных evidence

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §6.1, §20, §21, §22, §26, §28, §36 (ADR-005) |

## Контекст

Стек ТЗ фиксирует MySQL 8.x и MinIO (§6.1). Транзакционные данные и метаданные (сессии, ответы, события, инциденты) требуют ACID и индексов; evidence-клипы — это неизменяемые бинарные объекты объёмом мегабайты, для которых важны потоковая загрузка/выдача, lifecycle и SSE (§21). Хранение blob в СУБД раздувает binlog и ломает PITR (§26, §28 RPO ≤ 15 мин).

## Решение

1. **MySQL 8.x** — все таблицы ТЗ §20 (43 таблицы, см. `docs/architecture/data-dictionary.md`). Доступ через SQLAlchemy 2 async (`aiomysql`), миграции Alembic (`db/migrations`), в Celery — синхронный `pymysql`. Runtime использует ограниченный `DATABASE_URL`; DDL — только `MIGRATION_DATABASE_URL`.
2. **MinIO (S3 API)** — объекты evidence/exports/temp/avatars. В MySQL — только ссылка (`bucket`, `object_key`), хэш (`sha256`, `sha256_verified`), codec/duration/size/timestamps (`media_files`).
3. Доступ к объектам — только через presigned URL с коротким TTL (upload 900 с, download 120 с) и через backend streaming как fallback; MinIO не публикуется напрямую (§21; `MINIO_PUBLIC_ENDPOINT` — адрес шлюза).
4. Server-side encryption AES256 (`MINIO_SSE_ENABLED`), lifecycle retention и опциональный Object Lock/WORM (`legal_hold`).
5. Для unit-тестов — SQLite in-memory (`StaticPool`), поэтому перечисления хранятся как `VARCHAR` (`native_enum=False`), JSON — как `JSON`, timestamps — `DATETIME(6)` UTC через `UTCDateTime`.

## Причина

Разделение transactional metadata и binary evidence (§36): независимое масштабирование (MySQL replica vs distributed MinIO, §24), простой backup (mysqldump + binlog; MinIO replication в другой fault domain, §26), соответствие §21.

Альтернативы: PostgreSQL (отклонён — стек ТЗ и опыт эксплуатации вуза), blob в MySQL (отклонён — PITR/производительность), файловая система (отклонена — нет presigned/lifecycle/SSE).

## Последствия

**Положительные:** чистая модель данных; presigned upload снимает нагрузку с API; retention реализуется lifecycle-политиками и задачей worker.

**Отрицательные / риски:** две системы для backup/restore (§29 Recovery); согласованность «есть строка — нет объекта». Меры: статусы `media_files.status` (PENDING→UPLOADED→VERIFIED/FAILED), задача `verify_pending_uploads` каждые 60 с, `restore test` в runbook.

## Ссылки на код

- `apps/api/app/core/db.py` — `UTCDateTime`, `IdMixin`, `NAMING`, `make_engine` (SQLite/MySQL).
- `apps/api/app/core/storage.py` — `object_key()`, `Storage.presign_put/presign_get/head/put_bytes/delete/bucket_usage`, `_sse_args`.
- `apps/api/app/core/config.py` — `minio_*`, `presign_*_ttl_seconds`, `database_url`, `migration_database_url`.
- `apps/api/app/models/proctoring.py::MediaFile`.
- `db/migrations/env.py`, `apps/api/alembic.ini`, `apps/worker/worker/db.py`.
- `.env.example` — `MINIO_BUCKET_*`, `MINIO_SSE_ENABLED`.

## Связанные ADR

ADR-002, ADR-009, ADR-017.
