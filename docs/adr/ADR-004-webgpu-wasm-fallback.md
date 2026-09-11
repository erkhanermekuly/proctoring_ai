# ADR-004: Backend inference WebGPU с fallback на WASM/CPU

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §6.1, §13, §25, §27, §29, §31, §36 (ADR-004) |

## Контекст

Клиентский AI (ADR-001) должен работать на парке устройств студентов: от ноутбуков с дискретной GPU до бюджетных машин без WebGPU (Firefox, старые драйверы, корпоративные политики). ТЗ: основной backend — WebGPU, fallback — WASM/CPU (§13); критерий приёмки «WebGPU unavailable → WASM/CPU fallback» (§29, §31).

## Решение

1. Порядок выбора backend задаётся политикой: `inference.backend_preference = ["webgpu", "wasm", "cpu"]`. Выбор происходит на этапе System Check (§7) и фиксируется в `exam_sessions.client_info` и `system_check`.
2. Каждая версия модели декларирует `ai_model_versions.supported_backends` (`webgpu|wasm|cpu`); модель без поддержки текущего backend не загружается, соответствующий детектор отключается с техническим событием, а не нарушением.
3. Клиент отправляет в `sensor.status` поля `ai_backend` (`webgpu|wasm|cpu|off|unknown`), `ai_fps`, `ai_fallback`; сервер учитывает первый переход в fallback в `client_ai_fallback_total` и показывает `ai_fallback` проктору в карточке участника (`LiveParticipant.ai_fallback`).
4. На WASM/CPU FPS адаптивно снижается до `inference.min_fps` (2 FPS), приоритет сохраняется за детекторами face presence / multiple faces / browser guard; сохранение ответов не зависит от AI (§13).
5. Пороги temporal confirmation не зависят от FPS (заданы в секундах — `confirmation_seconds`), поэтому снижение частоты не порождает ложных событий.

## Причина

Совместимость устройств (§36) без отказа в допуске к экзамену; измеримость эффекта (§37: latency WebGPU vs WASM, FPS по классам устройств).

## Последствия

**Положительные:** экзамен доступен на любом актуальном Chrome/Edge (§28 Browser); телеметрия fallback в Grafana «AI quality» (§25).

**Отрицательные / риски:** на CPU качество детекции ниже (пропуски коротких событий). Меры: `SCENE_QUALITY_LOW` и `ai_fallback` видны проктору; в отчёте сессии фиксируется backend; научная оценка отдельно по классам устройств (§37).

## Ссылки на код

- `apps/api/app/bootstrap.py::_policy_config()["inference"]` — `backend_preference`, `min_fps`, `max_fps`.
- `apps/api/app/models/admin.py::AIModelVersion.supported_backends`; `bootstrap.ensure_ai_models` — `["webgpu","wasm","cpu"]`.
- `packages/contracts/src/index.ts::SensorStatus.ai_backend/ai_fps/ai_fallback`.
- `apps/api/app/services/session_runtime.py::update_sensor_status` → `metrics.client_ai_fallback_total`.
- `apps/api/app/core/metrics.py` — `client_ai_fallback_total`, `client_ai_fallback_rate`.
- `apps/api/app/schemas/proctor.py::LiveParticipant.ai_fallback`.

## Связанные ADR

ADR-001, ADR-013.
