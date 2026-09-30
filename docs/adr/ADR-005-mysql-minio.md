# ADR-005: MySQL для транзакционных данных и метаданных, закрытый MinIO для бинарных объектов

- Статус: принято
- Дата: 2026-09-29
- Основание: разделы 6, 16, 20, 21, 22, 26 и 36 ТЗ (ADR-005: «MySQL + MinIO — разделение
  transactional metadata и binary evidence»)

## Контекст

Платформа хранит два разных вида данных. Транзакционные: пользователи, экзамены, попытки, версии
ответов, события прокторинга, инциденты, решения, аудит — им нужны транзакции, ограничения
целостности, блокировки строк и точное время. Бинарные: видеоэпизоды evidence, снимки проверки
личности (биометрия), вложения вопросов, файлы ответов — десятки мегабайт, потоковая запись и
чтение с диапазонами, отдельный срок хранения. Хранение бинарных данных в СУБД раздувает бэкапы и
журналы и запрещено правилами проекта. ТЗ требует закрытый MinIO, короткоживущие ссылки,
retention и SHA-256 для каждого файла.

## Решение

1. **MySQL 8.x** — единственное хранилище транзакционных данных и метаданных
   ([data-model.md](../architecture/data-model.md)): InnoDB, `utf8mb4`, внешние ключи без каскадов,
   время `DATETIME(6)` в UTC, ключи идемпотентности и `object_key` — `utf8mb4_bin`, уровень изоляции
   `READ COMMITTED` ([ADR-012](ADR-012-mysql-datetime6-read-committed.md)), неизменяемость
   `audit_logs`, `answer_revisions`, `incident_reviews`, `proctoring_events` триггерами, binlog для
   PITR (`infra/docker/compose.yml`, `infra/backup/pitr.sh`, `docs/operations/backup-restore.md`). Схема меняется только
   миграциями Alembic (`apps/api/migrations/versions`), которые выполняет одноразовый сервис
   `migrate` отдельной привилегированной учётной записью (`MIGRATION_DATABASE_URL`).
2. **MinIO (S3-совместимый) без публикации наружу** — бинарные объекты в закрытом bucket
   `MINIO_EVIDENCE_BUCKET` (по умолчанию `proctoring-evidence`); доступ к MinIO есть только у API и
   worker внутри внутренней сети развёртывания (`apps/api/app/evidence_storage.py`) — учётной
   записью приложения с политикой одного bucket'а; bucket, политику и учётную запись создаёт
   одноразовое задание `minio-init` (`infra/docker/minio/minio-init.sh`), root-учётная запись MinIO
   приложению не передаётся. Объекты шифруются на стороне сервера (SSE-S3) по умолчанию: MinIO
   запускается со встроенным KMS (`MINIO_KMS_SECRET_KEY` обязателен), `minio-init` включает
   шифрование bucket'а (`MINIO_BUCKET_SSE=on`); чтение через API прозрачно.
3. **В MySQL — ссылка и метаданные**: `object_key`, `sha256`, `size_bytes`, `media_type`, для evidence
   также `codec`, `duration_ms`, интервал и события-триггеры, `expires_at`, `deleted_at`
   (`evidence_artifacts`, `identity_checks`, `media_files`).
4. **Ключи объектов по ТЗ §21**: `tenant/{org}/exam/{exam}/session/{session}/{yyyy}/{mm}/{dd}/{incident_id | no-incident}/{id}.{ext}`
   для evidence; тот же префикс с `identity/…` и `answers/{question_id}/…` для снимков и файлов
   ответов; `tenant/{org}/question/{question_id}/{yyyy}/{mm}/{dd}/{id}.{ext}` для вложений вопросов.
5. **Загрузка — потоком через API** (ТЗ §16 допускает «presigned URL или backend streaming»):
   регистрация метаданных → `PUT …/content` с `Content-Length`; тело читается **без открытой
   транзакции** во временный файл с проверкой размера, SHA-256 и сигнатуры формата; затем объект
   пишется в MinIO и строка переводится в `AVAILABLE`. Строка регистрируется до записи объекта
   (`PENDING`), поэтому объект без записи в БД не остаётся; зависшие `PENDING` удаляет worker.
6. **Выдача — только через API на том же origin** (`/api/v1/media/{token}` с поддержкой Range,
   [ADR-011](ADR-011-same-origin-media-delivery.md)); presigned URL MinIO браузеру не выдаются.
7. **Retention** — `expires_at` в метаданных и worker (`apps/api/app/evidence_retention.py`) с
   legal hold по статусам инцидентов; удаление объекта отмечается в строке (`DELETED`, `deleted_at`),
   метаданные и решения сохраняются.

## Последствия

- Резервное копирование и восстановление охватывают два хранилища, и их согласованность — часть
  регламента (`infra/backup/backup.sh`, `infra/backup/restore.sh`, `infra/backup/pitr.sh`,
  сверка `infra/backup/evidence-reconcile.sh`, `docs/operations/backup-restore.md`): строка может
  ссылаться на объект, удалённый по retention (`DELETED`), но не наоборот.
- Ключ KMS MinIO — критичный секрет: без него том MinIO и его снимки нечитаемы. Резервные копии
  содержат объекты, расшифрованные MinIO и зашифрованные ключом копий, поэтому восстанавливаются в
  MinIO с любым ключом KMS (`docs/operations/deployment.md`).
- Весь бинарный трафик проходит через API (загрузка и просмотр): реплики API должны иметь запас по
  сети и памяти; размеры ограничены (`EVIDENCE_MAX_BYTES` 50 МБ, снимок 2 МБ, файл ответа 10 МБ,
  вложение 5 МБ; `client_max_body_size` в `apps/web/nginx/app.conf`).
- Целостность проверяется при загрузке (SHA-256 клиента = SHA-256 полученных байт) и хранится для
  последующей сверки.

## Ограничения (не реализовано)

- Один bucket для всех видов объектов вместо `evidence`, `exports`, `temp`, `avatars` (ТЗ §21);
  биометрия отделена правами доступа (`identity.review`), но не отдельным bucket'ом.
- SSE-S3 использует встроенный KMS MinIO с одним ключом: онлайн-ротации нет (смена ключа — через
  резервную копию и восстановление объектов, `docs/operations/deployment.md`), KES с внешним KMS не
  настроен; объекты, записанные до включения SSE, остаются незашифрованными до перешифрования или
  удаления по сроку. Lifecycle-правила MinIO, репликация в отдельный домен отказа и Object
  Lock/WORM не настраиваются — это конфигурация развёртывания (`docs/operations/deployment.md`,
  `docs/operations/backup-restore.md`).
- Автоматического retention для таблиц MySQL (события, риск, ответы, аудит) нет — см.
  [data-model.md](../architecture/data-model.md), раздел 7.

Связанные документы: [ADR-002](ADR-002-event-based-evidence.md), [ADR-011](ADR-011-same-origin-media-delivery.md),
[ADR-012](ADR-012-mysql-datetime6-read-committed.md).
