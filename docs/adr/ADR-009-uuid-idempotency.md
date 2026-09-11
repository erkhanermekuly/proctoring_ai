# ADR-009: UUID `CHAR(36)` как первичный ключ и идемпотентные ключи `client_event_id` / `idempotency_key`

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §11, §17, §20, §23, §24 |

## Контекст

Критические операции должны быть идемпотентными (§17); при offline клиент накапливает ответы и события в IndexedDB и после reconnect повторно отправляет их, unsent events имеют sequence number, сервер сообщает последний подтверждённый sequence (§23). Несколько stateless-реплик (ADR-006) вставляют записи параллельно; клиент должен уметь ссылаться на ещё не сохранённые сущности (событие → evidence-клип).

## Решение

1. **Первичные ключи** всех доменных таблиц — UUID v4, генерируемый приложением (`IdMixin.id = String(36)`, `new_id()`), в MySQL — `CHAR(36)`. Исключение: `audit_logs.seq` — `BIGINT AUTO_INCREMENT`, задающий порядок hash-chain (ADR-010).
2. **Идемпотентность на уровне данных** (уникальные ключи в БД, не зависят от Redis):
   - `proctoring_events`: `UNIQUE (session_id, client_event_id)` — повторная отправка пакета возвращает `duplicates` без создания записей; `sequence_no` обновляет `exam_sessions.last_event_seq`, ответ содержит `acked_event_seq`.
   - `answer_revisions`: `UNIQUE (idempotency_key)`, `UNIQUE (answer_id, version)` — повтор autosave возвращает ту же ревизию; `source = online|offline_sync|admin`.
   - `sync_jobs.idempotency_key` — повторный запуск синхронизации не создаёт второго задания.
   - `media_files.object_key` — уникален; `exam_sessions (exam_id, user_id, attempt_no)` — нельзя создать вторую попытку тем же номером.
3. **Идемпотентность на уровне HTTP**: заголовок `Idempotency-Key` для критических POST (создание сессии, старт, submit, presign, ручной инцидент, review) — сохранённый ответ в Redis `idem:{scope}:{key}` (TTL 24 ч) с in-memory fallback.
4. Клиент генерирует `client_event_id` (UUID) и монотонный `seq` для каждого события; `Idempotency-Key` для запросов формируется на клиенте до отправки и сохраняется в IndexedDB вместе с payload.

## Причина

- UUID позволяет генерировать id на клиенте и в любой реплике без координации, не раскрывает объём данных (нет перебора id), удобен для object key MinIO §21.
- Уникальные ключи в БД дают строгую идемпотентность даже при отказе Redis и при гонке двух реплик.

Альтернативы: BIGINT auto-increment (отклонён — нужна координация, перебор id); ULID/UUIDv7 (отложено — см. риски).

## Последствия

**Положительные:** безопасный retry для клиента при плохой сети (§23); критерий приёмки «после разрыва сети ответы корректно синхронизируются» (§29).

**Отрицательные / риски:** случайный UUID в кластерном индексе InnoDB даёт разброс вставок и 36-байтные ключи во вторичных индексах. Меры: составные индексы по «горячим» запросам (`ix_proctoring_events_session_started`, `ix_exam_sessions_exam_status`), партиционирование `proctoring_events` в профиле Large (§24); при необходимости переход на UUIDv7 (упорядоченный) без изменения типа колонки — новым ADR.

## Ссылки на код

- `apps/api/app/core/db.py::IdMixin`, `new_id`.
- `apps/api/app/models/proctoring.py::ProctoringEvent` — `uq_proctoring_events_session_client_event`, `sequence_no`; `apps/api/app/models/exam.py::AnswerRevision` — `uq_answer_revisions_idempotency_key`; `ExamSession.last_event_seq`, `uq_exam_sessions_attempt`; `apps/api/app/models/admin.py::SyncJob.idempotency_key`.
- `apps/api/app/core/idempotency.py::get_cached/store`.
- `apps/api/app/schemas/events.py::ClientEventIn.client_event_id/seq`, `EventBatchResult.duplicates/acked_event_seq`.
- `packages/contracts/src/index.ts::ClientProctoringEvent.client_event_id/seq`.
- `docs/architecture/backend-conventions.md` — правило 6.

## Связанные ADR

ADR-005, ADR-006, ADR-010.
