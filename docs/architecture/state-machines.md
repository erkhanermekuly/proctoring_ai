# Конечные автоматы сущностей (ТЗ §35; `packages/contracts/states.json`)

Единственный источник истины — `packages/contracts/states.json` (версия 1.0.0). Backend проверяет переходы через `assert_transition(machine, current, target)` (`app/core/states.py`), выбрасывая `InvalidTransition` (HTTP 409 `invalid_transition`); frontend — через `canTransition()` из `@proctoring/contracts`. Любой переход сессии публикует `session.status`, инцидента — `incident.created`/`incident.reviewed`, и аудируется.

## Сессия экзамена (`session`)

ТЗ §35: `CREATED → SYSTEM_CHECK → IDENTITY_CHECK → READY → IN_PROGRESS → TEMP_OFFLINE → SUBMITTING → COMPLETED / TERMINATED`.

```mermaid
stateDiagram-v2
    [*] --> CREATED : POST /sessions
    CREATED --> SYSTEM_CHECK : начало system check
    CREATED --> TERMINATED
    SYSTEM_CHECK --> SYSTEM_CHECK : повтор проверки
    SYSTEM_CHECK --> IDENTITY_CHECK : require_identity
    SYSTEM_CHECK --> READY : identity не требуется (NOT_REQUIRED)
    SYSTEM_CHECK --> TERMINATED
    IDENTITY_CHECK --> IDENTITY_CHECK : RETRY (low quality / low light)
    IDENTITY_CHECK --> READY : VERIFIED / SKIPPED по политике
    IDENTITY_CHECK --> TERMINATED : FAILED по политике
    READY --> IN_PROGRESS : старт — snapshot, deadline_at
    READY --> TERMINATED
    IN_PROGRESS --> TEMP_OFFLINE : нет heartbeat > 30 с (watchdog)
    IN_PROGRESS --> SUBMITTING : студент завершил / дедлайн
    IN_PROGRESS --> TERMINATED : проктор (proctor:terminate) / offline_policy=terminate
    TEMP_OFFLINE --> IN_PROGRESS : heartbeat (reconnected)
    TEMP_OFFLINE --> SUBMITTING : дедлайн / offline_policy
    TEMP_OFFLINE --> TERMINATED : offline_policy=terminate после grace
    SUBMITTING --> COMPLETED : ответы зафиксированы, автогрейдинг
    SUBMITTING --> IN_PROGRESS : ошибка фиксации (повтор)
    SUBMITTING --> TERMINATED
    COMPLETED --> [*]
    TERMINATED --> [*]
```

| Группа | Состояния | Использование в коде |
|---|---|---|
| `active` | `IN_PROGRESS`, `TEMP_OFFLINE` | `ACTIVE_SESSION_STATES`; метрика `active_exam_sessions`; watchdog'и |
| `terminal` | `COMPLETED`, `TERMINATED` | `TERMINAL_SESSION_STATES`; после них ответы и события не принимаются |

Сопутствующие статусы сессии (не часть автомата): `identity_status` (`NOT_REQUIRED | PENDING | VERIFIED | RETRY | FAILED | SKIPPED`), `grading_status` (`NOT_GRADED | AUTO_GRADED | PENDING_MANUAL | GRADED`).

## Инцидент (`incident`)

ТЗ §35: `NEW → AUTO_GROUPED → NEEDS_REVIEW → CONFIRMED / REJECTED / INCONCLUSIVE → APPEALED → RESOLVED`.

```mermaid
stateDiagram-v2
    [*] --> NEW : Risk Engine group_incidents / ручной incident
    NEW --> AUTO_GROUPED : объединение соседних событий family (merge gap)
    NEW --> NEEDS_REVIEW
    AUTO_GROUPED --> NEEDS_REVIEW : в очередь проктора
    NEEDS_REVIEW --> CONFIRMED : incidents:review
    NEEDS_REVIEW --> REJECTED : incidents:review
    NEEDS_REVIEW --> INCONCLUSIVE : incidents:review
    CONFIRMED --> APPEALED : апелляция студента
    REJECTED --> APPEALED
    INCONCLUSIVE --> APPEALED
    CONFIRMED --> REJECTED : пересмотр — только committee (incidents:final)
    CONFIRMED --> INCONCLUSIVE : incidents:final
    REJECTED --> CONFIRMED : incidents:final
    REJECTED --> INCONCLUSIVE : incidents:final
    INCONCLUSIVE --> CONFIRMED : incidents:final
    INCONCLUSIVE --> REJECTED : incidents:final
    CONFIRMED --> RESOLVED
    REJECTED --> RESOLVED
    INCONCLUSIVE --> RESOLVED
    APPEALED --> RESOLVED : решение по апелляции
    RESOLVED --> [*]
```

Правила: решения (`decisions = CONFIRMED | REJECTED | INCONCLUSIVE`) принимает только человек (ADR-003); переходы между решениями доступны только Exam Committee и аудируются (`states.json.incident.notes_ru`); каждое решение — новая строка `incident_reviews` (append-only); `REJECTED` исключается из session risk; `RESOLVED` — терминальное.

## Экзамен (`exam`)

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> PUBLISHED : exams:publish (published_at)
    DRAFT --> ARCHIVED
    PUBLISHED --> DRAFT : снятие с публикации (нет активных сессий)
    PUBLISHED --> ARCHIVED
    ARCHIVED --> [*]
```

Сессии создаются только для `PUBLISHED` экзаменов в пределах окна назначения.

## Апелляция (`appeal`)

```mermaid
stateDiagram-v2
    [*] --> SUBMITTED : appeals:submit (в пределах appeal_window_hours)
    SUBMITTED --> UNDER_REVIEW : appeals:decide
    SUBMITTED --> ACCEPTED : appeals:decide
    SUBMITTED --> REJECTED : appeals:decide
    UNDER_REVIEW --> ACCEPTED
    UNDER_REVIEW --> REJECTED
    ACCEPTED --> [*]
    REJECTED --> [*]
```

Подача апелляции переводит связанный инцидент в `APPEALED`; решение — в `RESOLVED`. `ACCEPTED` исключает инцидент из риска и инициирует пересчёт `session_risk`.

## Медиа / evidence (`media`)

```mermaid
stateDiagram-v2
    [*] --> PENDING : POST /media/presign
    PENDING --> UPLOADED : POST /media/{id}/complete (head_object ok)
    PENDING --> FAILED : presign истёк (900 с) / ошибка PUT
    UPLOADED --> VERIFIED : worker verify_pending_uploads — SHA-256 совпал
    UPLOADED --> FAILED : hash не совпал / объект отсутствует
    FAILED --> PENDING : retry с backoff (новый presign)
    FAILED --> DELETED : retention / отказ от загрузки
    VERIFIED --> DELETED : retention_until, если не legal_hold и не keep_confirmed_incidents
    DELETED --> [*]
```

## Реализация

- `app/core/states.py`: `SessionStatus`, `IncidentStatus`, `ExamStatus`, `AppealStatus`, `MediaStatus`, `ProctoringMode`; `states_document()` читает JSON (путь — `PROCTORING_CONTRACTS_DIR`), `can_transition`, `assert_transition`.
- `packages/contracts/src/index.ts`: `SESSION_TRANSITIONS`, `INCIDENT_TRANSITIONS`, `canTransition(machine, from, to)`; тест `packages/contracts/test/catalog.test.mjs`.
- Все переходы сессии/инцидента сопровождаются `write_audit` и `publish_event` (conventions, правило 5).
