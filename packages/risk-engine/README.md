# @proctoring/risk-engine

Объяснимый мультимодальный Risk Engine платформы онлайн-прокторинга (ТЗ §15).
Пакет — **точный TypeScript-порт** серверной эталонной реализации на Python
(`python/risk_engine/engine.py`, `python/risk_engine/profiles.py`) с идентичной
численной семантикой. Он выполняется в браузере (Web Worker) и принимает
локальное решение о записи evidence (ТЗ §16); сервер тем же алгоритмом
считает session risk. Эквивалентность обеих реализаций фиксируется эталонными
векторами `vectors.json` (ADR-007 «Versioned model/policy — воспроизводимость»).

```
packages/risk-engine/
├── profiles.json        # профили Low / Balanced / Strict, спецификации сигналов, rule_version (канон)
├── vectors.json         # эталонные векторы, сгенерированы Python-реализацией
├── python/              # серверная реализация (pytest, generate_vectors.py)
├── src/                 # TypeScript-порт: types.ts, profiles.ts, engine.ts, round.ts, index.ts
└── test/                # Vitest: vectors.test.ts, engine.test.ts, profiles.test.ts
```

Каталог событий берётся из `packages/contracts/events.json` (ТЗ §34).

## Формула

```
R(t) = clip( Σ_i w_i · s_i(t) · q_i(t)  +  Σ_ij γ_ij · s_i(t) · s_j(t),  0, 1 )
```

| Символ | Смысл | Как вычисляется |
| --- | --- | --- |
| `s_i(t)` | нормализованный сигнал `i` ∈ [0, 1] | `presence · dur_factor` доминирующего события сигнала. `dur_factor = min(1, duration / saturation_seconds)` — короткое событие даёт малый вклад, длинное насыщается; `presence = 1` пока событие идёт, после окончания `exp(-(t − end) / decay_tau_seconds)`; событие, закончившееся раньше `t − window_seconds`, не учитывается (rolling window) |
| `q_i(t)` | качество/уверенность ∈ [0, 1] | `clip(confidence) · clip(quality)` доминирующего события. Низкое качество **снижает** вклад, а не повышает риск |
| `w_i` | вес сигнала из профиля | `weights[signal]`; для отключённых сигналов (accommodations) — 0 |
| `γ_ij` | усиление сочетания **независимых** сигналов | `gammas` профиля; вклад `γ · s_i · s_j` добавляется, только если оба сигнала подтверждены и не отключены |

Дополнительные правила (все — из ТЗ §13, §15):

- **Temporal confirmation.** Событие подтверждено, если `duration ≥ confirmation_seconds · confirmation_multiplier` (телефон по одному кадру не подтверждается). При `quality < min_quality` событие не подтверждается. Неподтверждённые сигналы возвращаются в `unconfirmed` с нулевым вкладом — UI может показать их как «наблюдение».
- **Доминирующее событие.** Из нескольких событий одного сигнала берётся то, у которого больше `s · q` (при равенстве — больше `s`); `event_ids` перечисляет все учтённые события.
- **Технические события** (`category = technical`: CAMERA_LOST, NETWORK_LOST, …) считаются отдельно в `technical_score` и не влияют на academic risk.
- **Сглаживание.** `score = α · raw + (1 − α) · previous` (EMA, `smoothing_alpha`); `timeline()` строит ряд с шагом `step`.
- **Уровень.** `level` = `high` при `score ≥ levels.high`, `medium` при `≥ levels.medium`, иначе `low`. `evidence_trigger = raw ≥ evidence_trigger` — локальный триггер записи evidence.
- **Инциденты.** `groupIncidents()` объединяет подтверждённые события одной family с разрывом ≤ `incident_merge_gap_seconds`; base severity — максимум по событиям; если рядом (± merge gap) есть ≥ `severity_escalation_min_families` независимых academic-family и для пары сигналов задана `γ`, severity повышается на уровень (`escalated = true`). Итоговый risk не является простой суммой событий.

## Профили

`profiles.json` содержит профили **Low**, **Balanced**, **Strict**; **Custom** — редактируемая копия Balanced (`loadProfile('custom')` → данные Balanced, дальше `profileFromDict()` с полями из БД `ai_profiles`). Каждый профиль версионирован: `id`, `version`, `created_at`, `author`; версия правил — `rule_version` документа (`RULE_VERSION`). Обе версии попадают в каждый `RiskResult` (`profile_version`, `rule_version`), что делает оценку воспроизводимой.

| Параметр | Low | Balanced | Strict |
| --- | --- | --- | --- |
| `window_seconds` / `decay_tau_seconds` | 120 / 20 | 120 / 30 | 180 / 45 |
| `smoothing_alpha` | 0.25 | 0.3 | 0.4 |
| `min_quality` / `confirmation_multiplier` | 0.4 / 1.5 | 0.3 / 1.0 | 0.25 / 0.75 |
| `levels` (medium / high) | 0.45 / 0.75 | 0.35 / 0.65 | 0.30 / 0.55 |
| `evidence_trigger` | 0.4 | 0.3 | 0.25 |
| `incident_merge_gap_seconds` / `severity_escalation_min_families` | 30 / 3 | 20 / 2 | 15 / 2 |

## Использование в браузере

```ts
import { RiskEngine, createRiskEvent, loadProfile, profileFromDict } from '@proctoring/risk-engine';

const engine = new RiskEngine(loadProfile('balanced'));
// или Custom-профиль организации (JSON из API/БД) с отключёнными gaze/head rules (ТЗ §27):
// const engine = new RiskEngine(profileFromDict(customJson, { disabledSignals: ['gaze_away', 'head_away'] }));

const events = [
  createRiskEvent({ id: 'e1', eventType: 'PHONE_DETECTED', startedAt: 100, endedAt: 103, confidence: 0.9, quality: 1 }),
  createRiskEvent({ id: 'e2', eventType: 'HEAD_AWAY', startedAt: 95, endedAt: null }), // продолжается
];

let previous: number | null = null;
function tick(nowSeconds: number) {
  const r = engine.evaluate(events, nowSeconds, previous);
  previous = r.smoothedScore;
  if (r.evidenceTrigger) ringBuffer.flush(nowSeconds); // ТЗ §16: pre/post seconds — из профиля
  ui.show(r.level, r.topFactors(3), r.unconfirmed);  // contributing signals (ТЗ §15)
  ws.send({ type: 'risk.update', ...r.toDict() });    // snake_case, как на сервере
}
```

Пакет не использует Node/DOM API (проверяется ESLint-правилами для `src/`), детерминирован (нет `Date.now()`, случайности, изменяемого глобального состояния) и пригоден для Web Worker: `RiskProfile` состоит из plain-объектов, `Map` и `Set` — переносится через `postMessage`/`structuredClone`.

Время везде — **epoch seconds** (число с плавающей точкой), как в Python-реализации.

### Публичный API

- `RiskEngine(profile)` — `evaluate(events, at, previousSmoothed?)`, `timeline(events, start, end, step = 5)`, `groupIncidents(events, now?)`, `RiskEngine.eventsFromDicts(rows)` (snake_case-строки API/БД; `quality_score` — синоним `quality`).
- `RiskResult` (`rawScore`, `smoothedScore`, `level`, `academicScore`, `technicalScore`, `contributions`, `interactions`, `technical`, `unconfirmed`, `profileVersion`, `ruleVersion`, `evidenceTrigger`, `topFactors(n)`, `toDict()`), `RiskSnapshot`, `IncidentGroup` — формы `toDict()` побайтно совпадают с Python `to_dict()`.
- Профили: `loadProfile(name, { disabledSignals })`, `profileFromDict(dict, { signals, disabledSignals })`, `toDict(profile)`, `levelFor`, `weight`, `technicalWeight`, `signalSpec`, `sortedGammas`, `gammaKey`, `RULE_VERSION`, `loadProfilesDocument()`.
- Каталог: `eventCatalog()`, `signalForEventType`, `familyForEventType`, `categoryForEventType`, `defaultSeverityForEventType`.
- Утилиты: `clip01`, `round6` (эквивалент Python `round(x, 6)`, включая half-to-even), `createRiskEvent`.

## Гарантия эквивалентности (ADR-007)

`vectors.json` генерируется Python-реализацией (`python/tests/generate_vectors.py`) и проверяется обоими тестовыми наборами: `python/tests/test_engine.py::test_vectors_match_python_reference` и `test/vectors.test.ts`. Для каждого probe сравниваются `raw_score`, `score`, `technical_score` (допуск 1e-6), `level`, а также `contributions`/`interactions` и инциденты (family, event_ids, severity, escalated, primary_type, category, …). Порт повторяет порядок суммирования, правила сортировки (`sorted()` Python ↔ `compareStrings`), обход пар `γ` в лексикографическом порядке и округление `round(x, 6)`, поэтому результаты совпадают побитово; единственный теоретический источник расхождения — реализация `exp()` в libm/V8 (≤ 1 ulp), что заведомо внутри допуска.

Порядок изменения правил или весов:

1. изменить `profiles.json` (новый `version`/`rule_version`, дата, автор) и/или `engine.py`;
2. `cd python && .venv/bin/python tests/generate_vectors.py` — перегенерировать `vectors.json`;
3. при изменении алгоритма — внести то же изменение в `src/engine.ts`;
4. `pytest` в `python/` и `npm test` здесь — оба должны быть зелёными.

## Скрипты

```
npm run build       # tsc -p tsconfig.build.json -> dist/ (ESM + .d.ts; JSON копируется рядом)
npm test            # vitest run
npm run typecheck   # tsc --noEmit
npm run lint        # eslint (flat config, typescript-eslint; в src/ запрещены Node API)
```

`main`/`types` указывают на `dist/risk-engine/src/index.*`: `rootDir` сборки — `packages/`, так как исходники импортируют `../profiles.json` и `../../contracts/events.json`. Сборка рассчитана на bundler (Vite/webpack): JSON импортируется обычным `import`, без import attributes, поэтому чистый Node ESM для `dist/` не поддерживается (тесты и приложение работают через Vite).
