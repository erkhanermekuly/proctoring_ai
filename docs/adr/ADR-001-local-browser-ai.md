# ADR-001: Локальный AI-анализ в браузере студента

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-09 |
| ТЗ | §1, §2, §6, §13, §22, §36 (ADR-001) |

## Контекст

ТЗ требует, чтобы основная обработка видео/аудио выполнялась локально в браузере, а на сервер передавались преимущественно события и метаданные (§2, §13). Постоянная облачная передача полного видеопотока явно исключена из границ продукта (§3). При 10 000+ одновременных сессий (§24) серверный inference потребовал бы GPU-кластера и передачи ~10k видеопотоков, что несовместимо с on-premise-развёртыванием вуза (§2, §22).

## Решение

1. Детекторы §13 (face presence, multiple faces, identity drift, head pose, gaze proxy, phone/object, voice activity, multiple speakers, scene quality) выполняются в браузере в Web Worker / Worker Pool на MediaPipe Tasks Vision и ONNX Runtime Web (`packages/client-ai`).
2. На сервер уходят только нормализованные события по контракту `ClientProctoringEvent` (`packages/contracts/src/index.ts`): `detector`, `model_version`, `confidence`, `quality_score`, `severity`, `started_at/ended_at`, `payload` — и агрегированный `sensor.status` (`ai_backend`, `ai_fps`, `ai_fallback`, `quality`). Сырые inference-данные каждого кадра не передаются ни по REST, ни по WebSocket (§24).
3. Частота inference адаптивна (2–10 FPS, `proctoring_policies.inference {min_fps, max_fps}`); при деградации устройства FPS снижается, но autosave ответов не останавливается (§13).
4. Видео покидает устройство только в виде коротких evidence-клипов вокруг событий (ADR-002) и — при разрешении политики `privacy.live_video_allowed` — live-просмотра в режимах Manual/Hybrid (§9).
5. Локальный Risk Engine (TypeScript-порт `packages/risk-engine/src`, паритет с Python по `vectors.json`) решает, когда записывать evidence (`evidence_trigger`), серверный — считает session risk (двухуровневая схема §15).

## Причина

- Privacy by design (§22): минимизация данных — сервер не видит поток, только события.
- Стоимость: клиентский GPU/CPU бесплатен для заказчика, сервер масштабируется по событиям, а не по кадрам.
- On-premise: не требуется GPU-инфраструктура в ЦОД вуза.

Альтернативы: серверный inference (отклонён — стоимость, приватность, трафик); гибрид с отправкой уменьшенных кадров (отклонён — всё равно постоянная передача видео, §3).

## Последствия

**Положительные:** горизонтальное масштабирование сервера по событиям; соответствие §3/§22; работа при узком канале (события — килобайты).

**Отрицательные / риски и меры:**
- Гетерогенность устройств → ADR-004 (fallback WebGPU→WASM/CPU), матрица браузеров (§29), `client_ai_fallback_rate` (§25).
- Клиент недоверенный: события можно подделать или подавить. Меры: серверный пересчёт риска по принятым событиям, temporal confirmation (ADR-013), технические события (CAMERA_LOST, SCENE_QUALITY_LOW) видны проктору, human-in-the-loop (ADR-003), фиксация версий моделей в сессии (ADR-014). Гарантий lockdown в web-режиме не даётся (§14).
- Версии моделей у разных студентов могут отличаться → `exam_sessions.model_versions` и `ai_model_versions` (ADR-007).

## Ссылки на код

- `packages/contracts/src/index.ts` — `ClientProctoringEvent`, `SensorStatus.ai_backend/ai_fps/ai_fallback`.
- `packages/contracts/events.json` — `source: client_ai|client_browser|client_sensor`, `detector`.
- `apps/api/app/schemas/events.py` — `ClientEventIn`, `EventBatchIn` (пакетный ingestion до 500 событий).
- `apps/api/app/services/session_runtime.py::update_sensor_status` — учёт `ai_fallback` в метрике `client_ai_fallback_total`.
- `apps/api/app/bootstrap.py::ensure_ai_models`, `_policy_config()["inference"]` — реестр моделей, `backend_preference`.
- `apps/api/app/models/admin.py::AIModel.runtime` — `mediapipe | onnxruntime-web | webaudio`.

## Связанные ADR

ADR-002, ADR-004, ADR-007, ADR-013, ADR-014.
