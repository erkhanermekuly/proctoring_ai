# ADR-002: Событийная запись evidence вместо полной записи экзамена

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §2, §3, §16, §21, §22, §28, §36 (ADR-002) |

## Контекст

ТЗ требует записывать только эпизоды вокруг событий/нарушений вместо обязательной полной записи (§2, §16) и относит «скрытую запись без уведомления» и «постоянную облачную передачу полного видеопотока» к границам проекта (§3). Полная запись 45–90-минутного экзамена на 1 000+ студентов даёт терабайты в неделю и противоречит принципу минимизации (§22, §28 Privacy).

## Решение

1. На клиенте ведётся **локальный зашифрованный ring buffer** камеры/микрофона/экрана (5–10 с; по умолчанию `pre_seconds = post_seconds = 8`, задаётся политикой `proctoring_policies.evidence` и профилем риска `evidence_pre_seconds/evidence_post_seconds`).
2. Клип формируется, когда локальный Risk Engine выдаёт `evidence_trigger` (`raw_score ≥ profile.evidence_trigger`, Balanced — 0.3) либо возникает событие high severity / ручной incident проктора. Соседние события одной family объединяются (`incident_merge_gap_seconds`), клип содержит контекст до и после триггера (§16, §29 критерий приёмки).
3. Для каждого файла сервер хранит SHA-256, codec, duration, size, timestamps (`media_files`), сам объект — в MinIO (ADR-005, ADR-017). Предпочтителен H.264, fallback WebM/VP8/VP9 (§16).
4. Offline: клипы ставятся в retry-очередь с exponential backoff (§16, §23); `media_files.upload_attempts` учитывает попытки.
5. Retention: правила `retention_rules` (evidence 90 дней по умолчанию, `keep_confirmed_incidents`, `legal_hold`), ночная задача `worker.tasks.retention.apply_retention` (02:30 UTC).
6. Просмотр/скачивание evidence аудируется (`evidence:read`, `evidence:download`, `media.presign_download` → `write_audit`).

## Причина

- Privacy by design и минимизация записи (§22, §28).
- Снижение storage на 1–2 порядка (§37 предусматривает измерение «full recording vs event-based»).
- Пропускная способность: клип 16–20 с вместо непрерывного потока.

Альтернатива «полная запись с последующим вырезанием» отклонена: нарушает §3 и §22, требует постоянной загрузки.

## Последствия

**Положительные:** соответствие §3/§22; дешёвое хранение; evidence привязан к incident и объясним.

**Отрицательные / риски и меры:**
- Нет возможности пересмотреть «между событиями». Мера: режим Recorded Review опирается на события + клипы, порог `evidence_trigger` настраивается по профилю (Strict — 0.25), `pre/post_seconds` до 120 с (`PresignIn`).
- Потеря клипа при закрытии вкладки до загрузки. Мера: retry-очередь в IndexedDB, `incidents.evidence_expected` показывает проктору «ожидается evidence».
- Юридическая значимость: опциональный Object Lock/WORM (§21) → `media_files.legal_hold`, SHA-256 + `sha256_verified`.

## Ссылки на код

- `packages/risk-engine/profiles.json` — `evidence_trigger`, `incident_merge_gap_seconds`, `evidence_pre_seconds`, `evidence_post_seconds`.
- `packages/risk-engine/python/risk_engine/engine.py::RiskResult.evidence_trigger`.
- `apps/api/app/core/config.py` — `evidence_pre_seconds_default=8`, `evidence_post_seconds_default=8`, `evidence_retention_days_default=90`.
- `apps/api/app/schemas/media.py` — `PresignIn.pre_seconds/post_seconds/trigger_at/sha256/codec/duration_ms`, `RetentionResult`.
- `apps/api/app/models/proctoring.py::MediaFile` — `started_at/ended_at/trigger_at/pre_seconds/post_seconds/sha256/encrypted_client_side/retention_until/legal_hold/upload_attempts`.
- `apps/api/app/models/admin.py::RetentionRule`; `apps/worker/worker/celery_app.py` — `retention-cleanup-nightly`.
- `apps/api/app/core/rbac.py::PERMISSION_DESCRIPTIONS[EVIDENCE_READ]` — «просмотр evidence аудируется».

## Связанные ADR

ADR-001, ADR-005, ADR-013, ADR-017.
