# ADR-001: локальный AI в браузере

- Статус: принято
- Дата: 2026-08-20
- Основание: разделы 6, 13 и 36 ТЗ

## Решение

Основной inference выполняется на устройстве студента в Web Worker/Worker Pool через WebGPU с WASM/CPU fallback. На сервер передаются нормализованные события, metadata и разрешённые evidence-эпизоды, но не обязательный постоянный полный видеопоток.

## Последствия

Решение минимизирует передачу персональных данных и server cost, но требует адаптивного FPS, контроля качества сцены, матрицы browser/device/GPU и явного тестирования fallback.


## Реализация (2026-09-29)

Движок — MediaPipe Tasks Vision 1.0.1 в module worker (`apps/web/src/proctoring/ai.worker.ts`):
BlazeFace short-range (лица, `FACE_MISSING`/`MULTIPLE_FACES`) и EfficientDet-Lite0 (классы
`cell phone`, `book` → `PHONE_DETECTED`/`BOOK_PAPER_DETECTED`). WASM-рантайм и модели отдаются
с origin приложения (`/mediapipe/wasm`, `/models`), внешние CDN не используются; версии моделей
(`aiModels.ts`, `public/models/MODELS.md`) уходят в `model_version` событий. GPU-делегат (WebGL2
в OffscreenCanvas) с fallback на CPU/WASM; при недоступности MediaPipe — Shape Detection API,
иначе честный статус «недоступен». Аудио: RMS-VAD (`audioMonitor.ts`) → `VOICE_ACTIVITY`,
звук не записывается. Проверка в реальном Chromium: `apps/web/scripts/ai-browser-check.mjs`.
Ограничения: gaze/head pose не реализованы; `paper` не распознаётся (нет класса в COCO);
`MULTIPLE_SPEAKERS` требует диаризации и не эмитится (с 24.12.2026 создаётся по речи при
неподвижных губах, без диаризации: docs/ai/model-cards.md, 5.2); для браузеров без WASM SIMD нужен
`vision_wasm_module_nosimd_internal`, которого в пакете нет.

## Уточнения после принятия (фаза B, 2026-09-29)

- Реализован сигнал поворота головы `HEAD_AWAY`: прокси рыскания по ключевым точкам BlazeFace с
  индивидуальной калибровкой и временным подтверждением (`apps/web/src/proctoring/headPoseTemporal.ts`);
  gaze по-прежнему не реализован.
- При проверке личности выполняется локальный контроль кадра и активный liveness («повернуть голову»,
  `apps/web/src/proctoring/liveness.ts`); результат передаётся проверяющему, решение принимает человек.
- Детекторы включаются по снимку политики сессии (режим `MANUAL`, флаги детекторов, приспособления
  студента — `apps/web/src/proctoring/settings.ts`).
- Выбор ускорения и цепочка отказа описаны в [ADR-004](ADR-004-webgpu-wasm-fallback.md), модели,
  пороги и ограничения — в [../ai/model-cards.md](../ai/model-cards.md).
