# ADR-010: Hash-chain audit log — неизменяемая история событий и review

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §4, §9, §11, §16, §22, §25, §28 |

## Контекст

ТЗ требует аудировать каждое действие, влияющее на результат экзамена (§4), фиксировать actor, action, object, old/new values, IP/device, timestamp (§22) и обеспечивать «неизменяемую историю событий и review» (§28). Просмотр evidence (§16) и изменение ответа после отправки (§11) также аудируются. Обычная таблица журнала защищена только правами СУБД: администратор БД или скомпрометированный сервис могут незаметно отредактировать или удалить записи.

## Решение

1. Таблица `audit_logs` — **append-only**: приложение только вставляет строки (`write_audit`), UPDATE/DELETE в коде отсутствуют; в production учётной записи `DATABASE_URL` рекомендуется не выдавать `UPDATE/DELETE` на эту таблицу (см. deployment).
2. Каждая запись связана с предыдущей записью **той же организации** хэш-цепочкой: `prev_hash` = `entry_hash` последней записи организации (по `created_at`, `seq`), `entry_hash = SHA-256(prev_hash ‖ canonical_json(body))`, где `body` — `action, object_type, object_id, actor_id, actor_role, organization_id, old_values, new_values, details, ip, created_at, prev_hash` в каноническом JSON (`sort_keys`, компактные разделители, `ensure_ascii=False`).
3. `verify_chain(rows)` пересчитывает цепочку и возвращает `(ok, индекс первой повреждённой записи)`; проверка доступна администратору (`audit:read`, MFA) и в тестах.
4. До записи `old_values/new_values/details` проходят `scrub()` — пароли, токены, secret, cookie, OTP, JWT и email заменяются масками; PII и токены не попадают в журнал (§25).
5. В запись добавляются `correlation_id` запроса (§25), `ip` (с учётом доверенных прокси), `user_agent`, `device`.
6. Retention аудита — отдельная цель `retention_rules.target = audit` (730 дней по умолчанию); удаление старых записей допускается только целыми префиксами цепочки с фиксацией «якоря» (hash последней удалённой записи) — процедура в runbook.
7. Аудируемые действия (минимум): `auth.login/login_failed/mfa_*/refresh_reuse_detected/logout/password_changed`, review и эскалация инцидентов, ручные инциденты, завершение сессии, `results:override`, presign download evidence, доступ к биометрии, изменение политик/профилей/ролей/интеграций/retention.

## Причина

Hash-chain даёт **обнаружимость** подмены при стоимости одной SELECT на запись и не требует внешних сервисов (важно для on-premise). Полный WORM (внешний журнал, блокчейн) избыточен для базового продукта, но цепочка позволяет позже «заякорить» `entry_hash` во внешнем хранилище (MinIO Object Lock, подпись) без изменения схемы.

## Последствия

**Положительные:** любое изменение/удаление записи внутри цепочки ломает все последующие хэши; критерий приёмки «Review фиксируется в audit log» (§29) проверяется тестом `verify_chain`.

**Отрицательные / риски и меры:**
- Последовательная зависимость записей одной организации → при высокой конкуренции возможны гонки за `prev_hash` (две записи с одинаковым `prev_hash`). Меры: запись выполняется в транзакции запроса; при масштабировании — per-org advisory lock или выделенный writer; `verify_chain` строится по `(created_at, seq)`.
- Цепочка не защищает от подмены «всей цепочки целиком» инсайдером с доступом к БД → периодический экспорт последнего `entry_hash` во внешнее хранилище (runbook), бэкапы с PITR (§26).
- Записи с `organization_id = NULL` (системные, reuse detection без пользователя) образуют отдельную цепочку.

## Ссылки на код

- `apps/api/app/core/audit.py::write_audit`, `verify_chain`, `_canonical`.
- `apps/api/app/core/logging.py::scrub` — маскирование секретов/PII.
- `apps/api/app/models/admin.py::AuditLog` — `seq`, `prev_hash`, `entry_hash`, индексы `ix_audit_logs_org_created`, `ix_audit_logs_object`, `ix_audit_logs_actor`.
- `apps/api/app/services/auth.py` — примеры аудита auth-событий; `apps/api/app/api/v1/auth.py::logout`.
- `apps/api/app/bootstrap.py::ensure_retention` — `audit: settings.audit_retention_days_default` (730).
- `apps/api/tests/test_auth.py` — проверка цепочки `verify_chain`.
- `docs/architecture/backend-conventions.md` — правило 3 (обязательный аудит).

## Связанные ADR

ADR-003, ADR-009, ADR-011.
