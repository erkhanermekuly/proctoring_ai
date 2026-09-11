# ADR-003: Human-in-the-loop — AI не принимает дисциплинарных решений

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §1, §3, §4, §5, §9, §27, §35, §36 (ADR-003), §38 |

## Контекст

Ключевой принцип ТЗ: единичный AI-сигнал не является доказанным нарушением; окончательное решение принимает проктор, преподаватель или комиссия (§1, §38). Автоматическое аннулирование результата только по AI-сигналу исключено из продукта (§3). Даже режим Full AI требует human review для дисциплинарного решения (§5).

## Решение

1. AI и браузерные детекторы порождают **события**; Risk Engine объединяет их в **инциденты** со статусом `NEW → AUTO_GROUPED → NEEDS_REVIEW`. Переход в `CONFIRMED / REJECTED / INCONCLUSIVE` выполняет только человек с правом `incidents:review` (proctor, teacher, committee); итоговые решения по спорным случаям и пересмотр решений — только `incidents:final` (Exam Committee) (`states.json.incident.notes_ru`).
2. История review **append-only** (`incident_reviews`): исходная запись инцидента и события не изменяются (§9 «без изменения исходной записи», §28 Audit), каждое решение аудируется (`write_audit`).
3. Risk score — вспомогательная метрика ранжирования очереди проктора (§9), сопровождается объяснением (`top_factors`, `RiskExplanation`), а не вердиктом (§15, §27). Отклонённые инциденты исключаются из риска (`RiskExplanation.excluded_incidents`).
4. Результат экзамена не изменяется автоматически по риску: изменение ответа после финальной отправки — только `results:override` с аудитом (§11), апелляция — отдельный процесс (`appeals`, §7, §35).
5. Сообщения студенту — нейтральные шаблоны без обвинений (`session_messages`, `MESSAGE_TEMPLATES`, §27).
6. Технические события (CAMERA_LOST, NETWORK_LOST…) помечены `category: technical` и не считаются нарушением (§15, §23).

## Причина

Снижение риска ложных обвинений (§36): ошибки детекторов (освещение, маски, похожие предметы — см. `ai_models.limitations`), возможные bias-эффекты (§37) и невозможность гарантировать lockdown в web-режиме (§14) делают автоматическое наказание неприемлемым для университетской среды.

## Последствия

**Положительные:** юридическая и этическая защищённость решений; прозрачность для апелляций; данные для оценки agreement AI ↔ human (§37).

**Отрицательные / риски:** нагрузка на прокторов при большом потоке событий. Меры: temporal confirmation и объединение событий (ADR-013), очередь по риску (§9), режим Recorded Review для отложенного просмотра (§5), эскалация teacher/committee (`incidents:escalate`).

## Ссылки на код

- `packages/contracts/states.json` — `incident.transitions`, `decisions`, `notes_ru`.
- `apps/api/app/core/rbac.py` — `INCIDENTS_REVIEW`, `INCIDENTS_FINAL`, `INCIDENTS_CREATE_MANUAL`, `INCIDENTS_ESCALATE`, `RESULTS_OVERRIDE`, `PERMISSION_DESCRIPTIONS`.
- `apps/api/app/models/proctoring.py::IncidentReview` («Append-only история review»), `Incident.last_decision`, `SessionMessage`.
- `apps/api/app/schemas/incidents.py` — `ReviewIn`, `EscalateIn`, `ResolveIn`; `apps/api/app/schemas/risk.py::RiskExplanation`.
- `apps/api/app/schemas/proctor.py::MessageIn.template`.
- `packages/contracts/events.json` — `category: technical` для CAMERA_LOST/MIC_LOST/NETWORK_LOST/SCENE_QUALITY_LOW/SCREEN_TRACK_ENDED.

## Связанные ADR

ADR-001, ADR-010, ADR-013.

## Дополнение (2026-09-11, ADR-022)

По решению заказчика по окончании сессии вычисляется **авто-вердикт** OpenProctorAI
(`passed / failed / suspicious / warning / violation`) по сумме severity нарушений. Вердикт — рекомендация
для проверяющего: он не меняет статус сессии, оценку и не аннулирует результат. Аннулировать результат или
засчитать его вопреки вердикту может только человек (преподаватель, администратор, комиссия) с обязательной
причиной; решение аудируется и не затирается пересчётом. Инциденты по-прежнему подтверждает или отклоняет человек,
и отклонённые исключаются из risk и вердикта.

