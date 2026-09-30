# ADR-004: ускоренный inference с переходом на WASM/CPU (WebGPU → WASM fallback)

- Статус: принято
- Дата: 2026-09-29
- Основание: разделы 6, 13, 29 (критерий приёмки 8 «WebGPU unavailable → WASM/CPU fallback»), 31 и 36 ТЗ
  (ADR-004: «WebGPU→WASM fallback — совместимость устройств»)

## Контекст

Клиентский AI работает на устройствах студентов (ADR-001): компьютерные классы без дискретного
GPU, ноутбуки разных поколений, браузеры с разной поддержкой WebGPU, WebGL2 и WebAssembly SIMD,
headless-среды тестирования. ТЗ требует основной backend WebGPU с переходом на WASM/CPU, адаптивную
частоту 2–10 FPS и продолжение экзамена при деградации устройства. Одновременно действуют CSP
(`script-src 'self' 'wasm-unsafe-eval'`, `worker-src 'self' blob:`) и требование on-premise: модели
и рантайм нельзя загружать с внешних CDN.

## Решение

1. **Движок — MediaPipe Tasks Vision 1.0.1 в module Web Worker** (`apps/web/src/proctoring/ai.worker.ts`).
   WASM-рантайм копируется при сборке в `/mediapipe/wasm/` (`apps/web/vite.config.ts`), модели лежат
   в `apps/web/public/models`; всё отдаётся с origin приложения.
2. **Выбор ускорения** (`apps/web/src/proctoring/aiRuntime.ts`, `selectAiBackend()`): если
   `navigator.gpu.requestAdapter()` возвращает адаптер — запрашивается `webgpu`, иначе `wasm`
   (при наличии WebAssembly), иначе `cpu`. В воркере для любого backend, кроме `cpu`, сначала
   создаётся детектор лиц с **GPU-делегатом MediaPipe** (он работает через WebGL2 в
   `OffscreenCanvas`), при ошибке — с **CPU-делегатом** (WASM, XNNPACK). Детектор предметов всегда
   использует CPU-делегат (редкий запуск, один WebGL-контекст на граф).
3. **Цепочка отказа**: MediaPipe → браузерный `FaceDetector` (Shape Detection API; только лица,
   без score, `model_version = shape-detection-face-v1`) → честный ответ `unavailable` с причиной.
   Воркер никогда не подставляет выдуманные наблюдения.
4. **Адаптивная нагрузка**: частота кадров 2–10 FPS (старт 5), подстраивается по задержке ответа
   воркера; детектор предметов — не чаще раза в 700 мс; инициализация — не дольше 45 с.
5. **Деградация не останавливает экзамен**: статус AI (`active`/`starting`/`unavailable`, а при
   отключении политикой — `disabled`), движок и текущий FPS видны студенту (строка состояния
   `ProctoringStatusBar`) и проктору (датчики `ai`, `ai_engine`, `fps` в heartbeat, событие
   `sensor.status`). Сохранение ответов, события браузера и evidence работают независимо от AI.

## Последствия

- Совместимость: движок поднимается и без WebGPU; проверено в headless Chromium 129 (SwiftShader,
  без аппаратного GPU) скриптом `apps/web/scripts/ai-browser-check.mjs` — все проверки пройдены,
  inference обеих моделей ≈ 140–200 мс на кадр в программном рендеринге
  ([model-cards.md](../ai/model-cards.md), раздел 10); E2E-набор Playwright подтверждает переход на
  WASM при недоступном WebGPU.
- **WebGPU-inference в строгом смысле не используется.** Ускорение даёт GPU-делегат MediaPipe через
  WebGL2; значение `backend` в ответе воркера — это запрошенный вариант (по наличию адаптера WebGPU),
  а не фактический делегат. Для метрик ТЗ §37 («latency WebGPU vs WASM») нужно передавать и
  измерять фактический делегат — пока не реализовано.
- ONNX Runtime Web (ТЗ §6) не используется: модели MediaPipe (`.tflite`) исполняются рантаймом
  MediaPipe. Переход на ONNX Runtime Web с WebGPU EP потребует конвертации моделей, новой строки
  `model_version` и повторной оценки (ADR-007).
- В `@mediapipe/tasks-vision` 1.0.1 нет ES-модульной сборки без SIMD
  (`vision_wasm_module_nosimd_internal`): браузеры без WebAssembly SIMD переходят на Shape Detection
  API или получают `unavailable`.
- Матрица устройств/браузеров/GPU (ТЗ §29 «Browser») пока проверена только на headless Chromium и
  E2E; проверка на реальных классах устройств (Chrome/Edge на Windows, ноутбуки без GPU, Firefox
  после compatibility test) — задача приёмки.

## Альтернативы (почему не выбраны сейчас)

- ONNX Runtime Web с WebGPU и WASM EP — прямое соответствие ТЗ §6, но требует собственных ONNX-моделей
  и их оценки; MediaPipe даёт готовые проверенные модели и единый рантайм для WASM и GPU.
- Inference на сервере — противоречит ADR-001 (передача видеопотока, нагрузка на сервер).
- Отказ от AI при отсутствии WebGPU — противоречит ТЗ §13 и §29 (обязательный fallback).

Связанные документы: [ADR-001](ADR-001-local-browser-ai.md), [ADR-007](ADR-007-versioned-model-policy.md),
[../ai/model-cards.md](../ai/model-cards.md).
