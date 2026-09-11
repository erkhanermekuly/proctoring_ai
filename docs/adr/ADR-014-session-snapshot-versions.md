# ADR-014: Фиксация policy / AI-profile / model versions в snapshot экзаменационной сессии

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §7, §11, §12, §15, §22, §31, §37 |

## Контекст

§22: «AI-модель и policy version фиксируются на момент старта экзаменационной сессии»; §31: версии моделей и политик зафиксированы; §37: воспроизводимость расчётов. Администратор может изменить политику, профиль риска или активную версию модели во время идущего экзамена; при апелляции (§7) нужно точно знать, какие правила действовали для конкретного студента.

## Решение

При переходе сессии `READY → IN_PROGRESS` (старт) сервер сохраняет в `exam_sessions` **копии**, а не ссылки:

| Поле | Содержимое | Источник |
|---|---|---|
| `policy_snapshot` (JSON) | детекторы, пороги, identity, evidence, offline, browser, privacy, inference | `proctoring_policies` экзамена (через `exams.policy_id`, иначе шаблон организации/режима) |
| `policy_version` | `proctoring_policies.version` | там же |
| `ai_profile_snapshot` (JSON) | веса, γ, levels, окно, α, `disabled_signals` (с учётом accommodations назначения/пользователя) | `ai_profiles` (`exams.ai_profile_id` или профиль политики) |
| `ai_profile_version` | `ai_profiles.version` (+ `rule_version` внутри snapshot) | там же |
| `model_versions` (JSON) | `{face_landmarker: "…", object_detector: "…", …}` — фактически загруженные клиентом версии | System Check клиента (`sensor.status`/`system_check`), сверяются с `ai_model_versions.is_active` |
| `proctoring_mode` | режим на момент старта | `exams.proctoring_mode` |
| `consent_version`, `consent_accepted_at` | версия privacy notice (`policy.privacy.notice_version`) | `consent_records` |
| `question_order`, `option_orders` | снимок выбора и порядка вопросов/вариантов | `services/randomization.build_snapshot` (детерминирован по `session.id`) |
| `deadline_at` | серверный дедлайн с учётом `extra_time_minutes` | расчёт при старте |

Правила использования:
1. Все последующие вычисления для сессии (пересчёт риска, группировка инцидентов, retention evidence, проверка identity threshold) читают **snapshot** (`profile_from_dict(session.ai_profile_snapshot)`), а не текущие таблицы.
2. Клиент получает snapshot политики в ответе старта сессии и работает с ним до конца попытки; смена политики применяется только к новым сессиям.
3. Каждое событие несёт `model_version`; расхождение с `model_versions` сессии логируется как аномалия (клиент обновил модель в середине экзамена).
4. Отчёт сессии (`GET /reports/sessions/{id}`) и `RiskExplanation.profile` выводят версии из snapshot; апелляционная комиссия видит те же параметры, что действовали в момент экзамена.

## Причина

Снимок — единственный способ гарантировать §22 при изменяемых справочниках без запрета на их редактирование; хранение JSON дешевле, чем полное версионирование всех справочников с temporal-таблицами. Детерминированная рандомизация по `session.id` делает snapshot вопросов воспроизводимым без хранения seed.

## Последствия

**Положительные:** воспроизводимость и защищаемость решений; безопасные горячие изменения политик; научная оценка по «замороженным» параметрам (§37).

**Отрицательные / риски:** дублирование данных в каждой сессии (несколько КБ JSON) — приемлемо; исправление ошибки в политике не «лечит» уже идущие сессии — осознанно (иначе нарушение §22); необходимо следить, чтобы код не читал `exams.policy_id` для активных сессий (правило в conventions).

## Ссылки на код

- `apps/api/app/models/exam.py::ExamSession` — `policy_snapshot`, `ai_profile_snapshot`, `model_versions`, `policy_version`, `ai_profile_version`, `consent_version`, `consent_accepted_at`, `question_order`, `option_orders`, `deadline_at`, `system_check`.
- `apps/api/app/services/randomization.py::build_snapshot`, `seed_for`.
- `packages/risk-engine/python/risk_engine/profiles.py::profile_from_dict` — восстановление профиля из snapshot.
- `apps/api/app/models/admin.py::ProctoringPolicy.version`, `AIProfile.version/rule_version`, `AIModelVersion.is_active`.
- `apps/api/app/models/admin.py::ConsentRecord.notice_version`.
- `apps/api/app/schemas/risk.py::RiskExplanation.profile`.

## Связанные ADR

ADR-007, ADR-013.
