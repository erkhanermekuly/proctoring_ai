# ADR-007: Версионирование AI-моделей, профилей риска и политик

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §10, §12, §13, §15, §22, §31, §32, §36 (ADR-007), §37 |

## Контекст

ТЗ требует: каждая версия правил и весов Risk Engine имеет version id, дату, автора (§15); результат идентификации и AI-событие содержат `model_version` (§12, §13); AI-модель и policy version фиксируются на момент старта сессии (§22); production-готовность включает «AI model versions и policy versions зафиксированы» (§31); научная оценка (§37) требует воспроизводимости.

## Решение

1. **Модели:** реестр `ai_models` (code, task, runtime, limitations — model card §32) и `ai_model_versions` (version, artifact_url, sha256, metrics Precision/Recall/F1/FPR/FNR, thresholds, supported_backends, is_active, released_at). Клиент указывает `model_version` в каждом событии.
2. **Профили риска:** канонический файл `packages/risk-engine/profiles.json` с `rule_version` («rules-1.0.0») и профилями `low/balanced/strict`, каждый — `id, version, name, created_at, author`. При bootstrap профили копируются в `ai_profiles` (глобальные шаблоны, `organization_id = NULL`); Custom-профиль организации — новая строка с новой `version`, `created_by`, `change_note`. Профили неизменяемы: правка = новая версия.
3. **Политики прокторинга:** `proctoring_policies.version` («policy-1.0.0»), шаблоны по режимам §5.
4. **Фиксация в сессии** (ADR-014): `exam_sessions.policy_version`, `ai_profile_version`, `model_versions`, `policy_snapshot`, `ai_profile_snapshot`, `consent_version`. Все результаты риска несут `profile_version` и `rule_version` (`risk_snapshots`, `session_risk`, `risk.updated`).
5. **Воспроизводимость алгоритма:** Python-реализация и TypeScript-порт Risk Engine проверяются одним набором golden-векторов `packages/risk-engine/vectors.json` (`version`, `rule_version`); рандомизация экзамена детерминирована по `session.id` (`services/randomization.py`).
6. Версии контрактов: `events.json.version`, `states.json.version` (semver).

## Причина

Воспроизводимость и научная оценка (§36, §37): при апелляции можно повторить расчёт риска с теми же весами и версиями моделей; A/B-сравнение версий детекторов по одинаковым сессиям.

## Последствия

**Положительные:** объяснимость и защищаемость решений; безопасное обновление моделей (новая версия не меняет уже идущие сессии).

**Отрицательные / риски:** рост числа версий → `is_active` только у одной версии модели; изменение `rule_version` (формулы) требует новой major-версии профилей и обновления `vectors.json`.

## Ссылки на код

- `packages/risk-engine/profiles.json`, `packages/risk-engine/python/risk_engine/profiles.py::RiskProfile`, `RULE_VERSION`, `load_profile`, `profile_from_dict`.
- `packages/risk-engine/vectors.json`, `packages/risk-engine/python/tests/test_engine.py`.
- `apps/api/app/models/admin.py::AIModel`, `AIModelVersion`, `AIProfile`, `ProctoringPolicy`.
- `apps/api/app/bootstrap.py::ensure_ai_models`, `ensure_ai_profiles`, `ensure_policies`.
- `apps/api/app/models/exam.py::ExamSession` — `policy_snapshot`, `ai_profile_snapshot`, `model_versions`, `*_version`.
- `apps/api/app/services/randomization.py::seed_for`.

## Связанные ADR

ADR-001, ADR-013, ADR-014.
