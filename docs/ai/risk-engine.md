# Risk Engine (ТЗ §15) и вердикт сессии

> **С 2026-09-11 риск сессии и вердикт считаются по логике OpenProctorAI** ([ADR-022](../adr/ADR-022-openproctor-ai-logic.md)).
> Формула R(t) из `packages/risk-engine` (разделы ниже, начиная с «Формула») больше не определяет score; из пакета
> используется только группировка событий в инциденты `group_incidents` — без temporal confirmation.

## Текущая схема (ADR-022, `apps/api/app/services/openproctor.py`, `risk.py`, `verdict.py`)

**severity_score** события считает сервер по типу (`calculate_severity` OpenProctorAI), значению клиента не доверяет:

| event_type | severity_score |
|---|---|
| MULTIPLE_FACES, IDENTITY_MISMATCH | 5 |
| PHONE_DETECTED, FACE_MISSING | 4 |
| VOICE_ACTIVITY, SECOND_DEVICE_DETECTED, BOOK_PAPER_DETECTED | 3 (книга от клиента, `op_type = object_detected`, — 1) |
| TAB_HIDDEN, WINDOW_BLUR | 2 |
| GAZE_AWAY, HEAD_AWAY, прочие академические | 1 |
| технические (NETWORK_LOST, CAMERA_LOST, SCENE_QUALITY_LOW …) | 0 |

**Риск сессии** — накопительно за всю сессию, без окна и сглаживания:

```
score = max( min(100, n·20), min(100, int(Σ severity_score · 5)) ) / 100
level: high ≥ 0.6, medium ≥ 0.3, иначе low
```

`n` и `Σ` — по академическим событиям, кроме событий отклонённых человеком инцидентов (REJECTED, в том числе после
принятой апелляции) и сигналов, выключенных политикой/accommodations (§27). `technical_score = min(1, n_tech·0.2)`.
Объяснение (`contributions`) — по типам событий: `count`, `severity_sum`, доля в score. Версии:
`openproctor-risk-2.0` / `openproctor-severity-1`.

**Инциденты**: мгновенное нарушение сразу создаёт или дополняет инцидент NEEDS_REVIEW (близкие события одного
семейства объединяются); подтверждает или отклоняет — человек.

**Вердикт** по окончании сессии (COMPLETED / TERMINATED) — порт `ExamAnalyzer`:

```
effective = Σ severity_score, а если он 0 — n·2
0 и процент ≥ проходного → passed; 0 → failed; ≤ 5 → suspicious; ≤ 10 → warning; иначе → violation
проходной = exam.pass_score_percent, иначе 70
```

Итог — `exam_sessions.verdict` и `ai_summary {total_violations, total_severity, effective_severity, violation_types,
type_counts, score_percent, pass_mark, analysis_version, computed_at}`. Пересчёт — при submit, terminate, review
инцидента, решении по апелляции, ручной оценке. Человек ставит `verdict_override` («Засчитать» / «Аннулировать»,
`PATCH /sessions/{id}/verdict-override`, причина обязательна, аудит `session.verdict_override`); пересчёт его не
затирает. WS `session.verdict` — только в канал экзамена. Студент видит лишь `annulled`.

---

## Справка: формула R(t) пакета `packages/risk-engine` (ADR-013, не применяется к score)

## Формула

```
R(t) = clip( Σᵢ wᵢ·sᵢ(t)·qᵢ(t) + Σᵢⱼ γᵢⱼ·sᵢ(t)·sⱼ(t), 0, 1 )
```

| Символ | Смысл | Как вычисляется (`engine.py`) |
|---|---|---|
| `sᵢ(t)` | нормализованный сигнал 0..1 | `presence · min(1, duration / saturation_seconds)`; `presence = 1` пока событие идёт, затем `exp(−(t − end)/decay_tau_seconds)`; события старше `window_seconds` отбрасываются |
| `qᵢ(t)` | качество/уверенность 0..1 | `confidence · quality` события |
| `wᵢ` | вес сигнала | профиль (`weights`), 0 для `disabled_signals` |
| `γᵢⱼ` | усиление сочетания независимых сигналов | профиль (`gammas`), применяется, если оба сигнала подтверждены и academic |
| `clip` | ограничение 0..1 | итог не является суммой событий |

Дополнительно:
- **Temporal confirmation:** событие учитывается, только если `duration ≥ confirmation_seconds · confirmation_multiplier` и `quality ≥ min_quality`; иначе попадает в `unconfirmed` с нулевым вкладом.
- **Technical vs academic:** `technical_score = clip(Σ technical_weight · s · q)` считается отдельно и не влияет на `score/level`.
- **Сглаживание:** `smoothed = α·raw + (1−α)·previous`; `level` — по `smoothed` (`levels.medium/high`); `evidence_trigger = raw ≥ evidence_trigger` (по мгновенному значению).
- **Инциденты:** подтверждённые события одной family с разрывом ≤ `incident_merge_gap_seconds` объединяются; при пересечении с другими academic-family (и наличии γ-пары) severity повышается на уровень.

## Профили (`profiles.json`)

| Параметр | Low `low-1.0.0` | Balanced `balanced-1.0.0` (default) | Strict `strict-1.0.0` | Custom |
|---|---|---|---|---|
| `window_seconds` | 120 | 120 | 180 | копия Balanced, редактируется |
| `decay_tau_seconds` | 20 | 30 | 45 | |
| `smoothing_alpha` | 0.25 | 0.3 | 0.4 | |
| `min_quality` | 0.4 | 0.3 | 0.25 | |
| `confirmation_multiplier` | 1.5 | 1.0 | 0.75 | |
| `levels` medium / high | 0.45 / 0.75 | 0.35 / 0.65 | 0.30 / 0.55 | |
| `evidence_trigger` | 0.4 | 0.3 | 0.25 | |
| `incident_merge_gap_seconds` | 30 | 20 | 15 | |
| `severity_escalation_min_families` | 3 | 2 | 2 | |
| `evidence_pre/post_seconds` | 6 / 6 | 8 / 8 | 10 / 10 | |
| γ-пар | 5 | 10 | 10 | |
| `w(phone)` / `w(multiple_faces)` / `w(identity_mismatch)` | 0.55 / 0.45 / 0.55 | 0.7 / 0.6 / 0.7 | 0.85 / 0.75 / 0.85 | |
| `w(gaze_away)` | 0.0 | 0.08 | 0.12 | |

Каждый профиль имеет `id, version, name, created_at, author` (§15). Полная таблица весов и γ — [event-catalog.md](event-catalog.md). Custom-профиль организации хранится в `ai_profiles` (`kind=custom`, новая `version`, `created_by`, `change_note`, `disabled_signals` для accommodations) и собирается `profile_from_dict`.

## Примеры (golden-векторы `vectors.json`, профиль Balanced если не указано)

### «single-frame phone unconfirmed»
`PHONE_DETECTED` 100.0–100.2 с, conf 0.9, q 0.9. `confirmation_seconds(phone)=2` → длительность 0.2 с не подтверждена → `raw = 0`, `level = low`, contributions пусты. Инцидент не создаётся (§13: телефон не по одному кадру).

### «confirmed phone»
`PHONE_DETECTED` 100–103 с, conf 0.9, q 1.0.
- t = 103: duration 3 ≥ 2 ✓; saturation 3 → `s = 1.0`; `q = 0.9`; `w = 0.7` → contribution **0.63** → `raw 0.63`, level **medium** (≥ 0.35, < 0.65).
- t = 110: `presence = exp(−7/30) = 0.792` → contribution 0.499 → medium.
- t = 160: `s = 0.150` → 0.094 → low. t = 300: за пределами окна 120 с → 0.

### «low quality excluded»
Тот же телефон, но `quality = 0.1 < min_quality 0.3` → не подтверждён → `raw = 0`. Низкое качество не создаёт риск (§12, §15).

### «phone + head_away interaction»
`PHONE_DETECTED` 100–103 (1.0/1.0), `HEAD_AWAY` 95–110 (1.0/1.0). t = 104:
- phone: `s = exp(−1/30) = 0.967`, contribution 0.7·0.967 = **0.677**;
- head_away: duration 9 / saturation 15 → `s = 0.6`, contribution 0.2·0.6 = **0.12**;
- γ(phone, head_away) = 0.2 → 0.2·0.967·0.6 = **0.116**;
- `raw = 0.913` → **high**. Объяснение (`contributions`, `interactions`) показывает, что сочетание независимых сигналов подняло риск.

### «technical only»
`CAMERA_LOST` и `NETWORK_LOST` с 100 с (продолжаются). t = 101: `technical_score = 0.8·(1/5) + 0.4·(1/30) = 0.173`, t = 130: `0.8 + 0.4 → clip 1.0`; при этом `raw = 0`, `level = low` — технические проблемы не являются нарушением (§23).

### «saturation clip» (Strict)
PHONE + MULTIPLE_FACES + IDENTITY_MISMATCH + TAB_HIDDEN одновременно: 0.85 + 0.75 + 0.85 + 0.45 > 1 → `raw = 1.0`. Итог ограничен, а не суммируется.

### «low profile stricter confirmation» (Low)
`PHONE_DETECTED` 100–102.5 (2.5 с): требуется 2 · 1.5 = 3 с → не подтверждён → 0. `HEAD_AWAY` 100–110 при t = 110: 10 ≥ 4·1.5 = 6 ✓; `s = 10/15 = 0.667`, `q = 0.81`, `w = 0.1` → **0.054**, low.

### «smoothing chain»
`PHONE_DETECTED` 100–120 (1.0/1.0), шаг 5 с, α = 0.3: raw = 0.7 с t = 105; smoothed: 0.21 → 0.357 → 0.460 → 0.532 → 0.550 (t = 125, raw уже спадает до 0.593). Уровень `medium` достигается при t = 110 — EMA сглаживает всплески (§15 rolling window/temporal smoothing).

### «incident grouping» (`now = 500`)
События: TAB_HIDDEN 100–104, 110–112, 200–203; FACE_MISSING 101–106; PHONE_DETECTED 300–300.3; CAMERA_LOST 400–405; VOICE_ACTIVITY 205–215 (0.7/0.8); PROCTOR_MANUAL 250.
Результат `group_incidents`:
1. `browser_focus:0` — TAB_HIDDEN t1+t2 (разрыв 6 с ≤ 20) → base **medium**, пересекается с family `face` и есть γ(face_missing, tab_hidden) → **high**, `escalated: true`, `co_occurring_families: [face]`.
2. `face:1` — FACE_MISSING f1 → аналогично эскалирован до **high** (co-occurring `browser_focus`).
3. `browser_focus:2` — TAB_HIDDEN t3 (200–203) — отдельный инцидент (разрыв 88 с); рядом VOICE_ACTIVITY (205–215, audio) — эскалация требует γ-пары, для `tab_hidden`+`voice_activity` её нет → остаётся medium.
4. `audio:*` — VOICE_ACTIVITY (10 с ≥ 1 с) → low/medium.
5. `manual:*` — PROCTOR_MANUAL (confirmation 0) → инцидент проктора.
6. `device:*` — CAMERA_LOST → **technical** инцидент (не academic).
7. PHONE_DETECTED 0.3 с — **не подтверждён**, инцидент не создаётся.

## Серверный контур

```mermaid
flowchart LR
    E[POST /sessions/id/events] --> I[ingest_events\nвалидация · дедупликация · proctoring_events]
    I --> G[RiskEngine.group_incidents\n→ incidents / incident_events]
    I --> V[RiskEngine.evaluate\nprevious_smoothed = session_risk.score]
    V --> SR[(session_risk · risk_snapshots\nexam_sessions.risk_score/level)]
    G --> WS1[[incident.created]]
    V --> WS2[[risk.updated]]
    R[PATCH /incidents/id/review\nREJECTED / апелляция ACCEPTED] --> X[recompute_session_risk\nисключить отклонённые события]
    X --> SR
```

- Профиль берётся из `exam_sessions.ai_profile_snapshot` (ADR-014), `disabled_signals` — из accommodations.
- Для завершённых сессий `RiskExplanation.reference = peak` (момент максимума), для активных — `now`.
- Пересчёт при review: события REJECTED-инцидентов исключаются (`excluded_incidents`), `confirmed_incidents/rejected_incidents` обновляются; `peak_score` сохраняется как исторический максимум.

## API (роутер `risk.py`, permissions `risk:read`; схемы `app/schemas/risk.py`)

| Операция | Ответ | Назначение |
|---|---|---|
| объяснение риска сессии | `RiskExplanation {score, raw_score, level, academic_score, technical_score, contributions[{signal,s,q,w,contribution,event_ids}], interactions[{signals,gamma,contribution}], technical[], unconfirmed[], profile, excluded_incidents, evidence_trigger, reference}` | UI проктора: contributing signals (§15, §27) |
| таймлайн | `RiskTimelineOut {profile_version, rule_version, points[{at, score, raw_score, level, technical_score, top_factors}]}` | временная шкала риска рядом с evidence (§8) |
| предпросмотр профиля (`ai:manage`) | `RiskPreviewIn {profile: low\|balanced\|strict\|{custom}, disabled_signals, events[≤2000], at, timeline_step}` → `RiskPreviewOut {profile, result, incidents, timeline}` | калибровка Custom-профиля администратором до применения; эксперименты §37 |

`risk.updated` по WebSocket несёт `{score, level, academic_score, technical_score, top_factors (топ-5), profile_version, rule_version}`.

## Клиентский контур

TS-порт запускается в воркере над локальной очередью событий (после temporal confirmation) с тем же профилем из snapshot сессии: при `evidence_trigger` формируется клип из ring buffer; локальный `score` может отправляться в `risk_snapshots (source=client)` для сравнения с серверным (§37).

## Тесты и паритет

- `packages/risk-engine/python/tests/test_engine.py` — прогон всех кейсов `vectors.json` (probes: `raw_score`, `score`, `technical_score`, `level`, `contributions`, `interactions`; incidents).
- `packages/risk-engine/python/tests/generate_vectors.py` — регенерация векторов при изменении правил (требует новой `rule_version` и обновления TS-порта).
- Любое изменение весов/порогов = новая версия профиля (ADR-007).
