# ADR-013: Семантика Risk Engine — s/q/w/γ, temporal confirmation, technical vs academic, EMA, эскалация severity, профили и версии

| Поле | Значение |
|---|---|
| Статус | Заменено [ADR-022](ADR-022-openproctor-ai-logic.md): session risk и локальный risk считаются по формуле OpenProctorAI; группировка инцидентов `group_incidents` остаётся, но без temporal confirmation |
| Дата | 2026-09-09 |
| ТЗ | §1, §12, §13, §15, §16, §27, §34, §37 |

## Контекст

ТЗ §15 задаёт формулу `R(t) = clip(Σ wᵢ·sᵢ(t)·qᵢ(t) + Σ γᵢⱼ·sᵢ(t)·sⱼ(t), 0, 1)` и требования: rolling window / temporal smoothing; профили Low, Balanced, Strict, Custom; UI показывает contributing signals; технические события отделены от academic risk; низкое качество снижает confidence, а не повышает риск; близкие события объединяются в incident; комбинации независимых сигналов могут повышать severity; итоговый risk не является простой суммой; каждая версия правил имеет version id, дату, автора. §13: phone/object не подтверждается по одному кадру; gaze/head pose используют temporal threshold. Формула ТЗ не определяет, как из событий с длительностью получить `sᵢ(t)` и `qᵢ(t)` — это решение фиксирует ADR.

## Решение

Реализация — `packages/risk-engine` (Python `risk_engine` для сервера, TypeScript-порт для браузера; паритет проверяется `vectors.json`).

### Сигналы, события и каталог
Каждый `event_type` каталога (`events.json`) отображается на `signal` (например `PHONE_DETECTED → phone`), `family` (`objects`) и `category` (`academic|technical`). Для каждого сигнала в `profiles.json.signals` заданы `saturation_seconds` и `confirmation_seconds`.

### s — нормализованный сигнал (0..1)
Для события с `started_at`, `ended_at` (None = продолжается) в момент `t`:
- `duration = min(end, t) − started_at`; `dur_factor = min(1, duration / saturation_seconds)` — сигнал **насыщается** по длительности (30 с взгляда в сторону весят не больше, чем `saturation` 30 с);
- `presence = 1` пока событие идёт, после окончания — экспоненциальный спад `exp(−(t − end) / decay_tau_seconds)`;
- события старше `window_seconds` (rolling window, 120–180 с) отбрасываются;
- `s = clip01(presence · dur_factor)`.
Из нескольких событий одного сигнала берётся то, у которого максимально `s·q`; их id попадают в `event_ids` объяснения.

### q — качество/уверенность (0..1)
`q = clip01(confidence) · clip01(quality)`. Низкое качество кадра **уменьшает** вклад, а не увеличивает риск (§15); `SCENE_QUALITY_LOW` — техническое событие.

### Temporal confirmation
Событие считается подтверждённым, если `duration ≥ confirmation_seconds · confirmation_multiplier` **и** `quality ≥ min_quality` профиля. Неподтверждённые события не дают вклада (contribution = 0), но возвращаются в `unconfirmed` для объяснения; они **не создают инцидентов**. Так реализованы «phone не по одному кадру» (phone: 2 с) и temporal threshold gaze/head (6 с / 4 с). Браузерные события (TAB_HIDDEN, FULLSCREEN_EXIT, COPY_PASTE …) имеют `confirmation 0` — они дискретны и достоверны.

### w и γ — веса и взаимодействия
`w` — вес сигнала из профиля (`weights`); отключённые сигналы (`disabled_signals`, accommodations §27) имеют `w = 0` и исключаются из γ. `γᵢⱼ` заданы для пар **независимых** сигналов (phone+head_away, voice_activity+multiple_speakers, face_missing+tab_hidden, multiple_faces+voice_activity …) и добавляют `γ·sᵢ·sⱼ` только когда оба сигнала подтверждены и academic. Итог `raw = clip01(Σ w·s·q + Σ γ·s·s)` — благодаря насыщению и clip риск не является суммой событий.

### Technical vs academic
Сигналы `category = technical` (camera_lost, mic_lost, network_lost, screen_track_ended, scene_quality_low) считаются **отдельно**: `technical_score = clip01(Σ technical_weight·s·q)`, в `raw`/`level` не входят, отображаются проктору как технический статус (§23: потеря сети — не нарушение).

### Сглаживание и уровни
`smoothed = α·raw + (1 − α)·previous_smoothed` (EMA, `smoothing_alpha` 0.25–0.4; первый отсчёт = raw). Уровень по `smoothed`: `high ≥ levels.high`, `medium ≥ levels.medium`, иначе `low`. `evidence_trigger = raw ≥ profile.evidence_trigger` — по **мгновенному** значению, чтобы не опоздать с записью клипа (ADR-002). `timeline(start, end, step)` строит ряд снимков (`risk_snapshots`).

### Инциденты и эскалация severity
`group_incidents`: подтверждённые события сортируются по времени; события одной `family` с разрывом ≤ `incident_merge_gap_seconds` (15–30 с) сливаются в одну группу (`key = family:index`). Категория группы — technical, только если все события technical. `base_severity` = максимум severity событий; `primary_type` — событие с наибольшей каталожной severity/частотой. Если у academic-группы есть ≥ `severity_escalation_min_families − 1` **других** academic-family, пересекающихся по времени (± merge gap), и хотя бы для одной пары сигналов определён `γ`, severity повышается на один уровень (`escalated = true`, `co_occurring_families`). Так «TAB_HIDDEN + FACE_MISSING» становятся `high` (см. `vectors.json` «incident grouping»).

### Профили и версии
`profiles.json`: `rule_version = rules-1.0.0` (версия формулы/кода), профили `low/balanced/strict` — `id, version, name, created_at, author`, параметры окна, α, `min_quality`, `confirmation_multiplier` (Low 1.5 — строже подтверждение, Strict 0.75), веса, γ, `levels`, `evidence_trigger`, merge gap, `severity_escalation_min_families`, pre/post seconds. `Custom` — редактируемая копия Balanced, сохраняемая в `ai_profiles` новой версией (`profile_from_dict`). Каждый результат несёт `profile_version` и `rule_version`.

### Сервер и клиент
Сервер: `ingest_events → recompute_session_risk` → `session_risk`, `risk_snapshots`, `risk.updated` (`top_factors` = топ-5 вкладов), `RiskExplanation` (contributions, interactions, technical, unconfirmed, `excluded_incidents` — REJECTED-инциденты исключаются из риска). Клиент: тот же алгоритм на локальной очереди событий решает `evidence_trigger`. `POST /risk/preview` позволяет администратору проверить профиль на наборе событий до применения.

## Причина

Формализация даёт объяснимость (каждое число раскладывается на `s, q, w, contribution, event_ids`), устойчивость к шуму (confirmation + насыщение + EMA), и воспроизводимость (версии + golden-векторы, ADR-007). Разделение технических сигналов защищает студентов с плохой техникой от роста «academic» риска (§1, §23).

## Последствия

**Положительные:** соответствие всем пунктам §15 и критериям §29 («phone требует temporal confirmation»); один алгоритм на клиенте и сервере.

**Отрицательные / риски и меры:** параметры профилей заданы экспертно и требуют калибровки по данным §37 (precision/recall по детекторам, agreement с прокторами) — изменение весов = новая версия профиля; EMA сглаживает и запаздывает при коротких всплесках — компенсируется `evidence_trigger` по raw; γ-таблица ограничена перечисленными парами — расширение требует новой `rule_version` только при изменении формулы, иначе — версии профиля.

## Ссылки на код

- `packages/risk-engine/python/risk_engine/engine.py` — `RiskEngine._event_value` (s, q, confirmed), `evaluate`, `timeline`, `group_incidents`, `RiskResult.top_factors`.
- `packages/risk-engine/python/risk_engine/profiles.py` — `RiskProfile`, `SignalSpec`, `load_profile`, `profile_from_dict`, `RULE_VERSION`.
- `packages/risk-engine/profiles.json`, `packages/risk-engine/vectors.json`, `packages/contracts/events.json`.
- `apps/api/app/schemas/risk.py` — `RiskExplanation`, `RiskPreviewIn/Out`, `RiskTimelineOut`; `apps/api/app/models/proctoring.py::SessionRisk`, `RiskSnapshot`, `Incident.factors/escalated/base_severity/group_key`.
- `apps/api/app/models/admin.py::AIProfile` (`kind`, `version`, `rule_version`, `config`, `disabled_signals`).

## Связанные ADR

ADR-002, ADR-003, ADR-007, ADR-014.
