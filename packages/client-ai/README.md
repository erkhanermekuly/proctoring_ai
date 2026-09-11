# @proctoring/client-ai

Client AI package платформы онлайн-прокторинга: локальный анализ видео/аудио в браузере студента
(ТЗ §13), контроль браузера (§14), локальный risk score (§15), событийная запись evidence с
encrypted ring buffer (§16), offline-очереди (§23), system check и identity/liveness (§12).
На сервер передаются только события, метаданные и клипы evidence вокруг триггеров — не видеопоток (ADR-001, ADR-002).

Принципы (ТЗ §1, §15): единичный AI-сигнал не является доказанным нарушением; низкое качество
снижает confidence, а не повышает риск; технические события (потеря сети/камеры) не являются нарушением;
версии моделей и профиля риска фиксируются на старте сессии; решение принимает человек.

## Архитектура

```
apps/web (proctoringAdapter.ts) ──── createProctoringEngine(config) ──── ProctoringEngine
   │  on('event')   → EventSender → POST /sessions/{id}/events (батчи, seq, ack)     │
   │  on('evidence')→ EvidenceUploader → presign → PUT/stream → complete            │
   │  on('sensor')  → heartbeat / SensorBar;  on('risk') → UI;  on('backend')        │
   └──────────────────────────────────────────────────────────────────────────────────┘
ProctoringEngine
 ├─ backend.ts        selectBackend: WebGPU → WASM(simd/threads) → CPU (ADR-004)
 ├─ workers/          WorkerPool: vision.worker (MediaPipe FaceLandmarker), objects.worker (ONNX YOLO),
 │                    embedder.worker (ONNX face embedder); fallback — те же классы inline в main thread
 ├─ frame-loop.ts     rVFC/rAF/setTimeout + AdaptiveFpsController (2–10 FPS, снижение при латентности)
 ├─ detectors/        EpisodeTracker (temporal confirmation, гистерезис, сегменты 30 с) + 9 детекторов
 ├─ audio/            AudioWorklet/ScriptProcessor → RMS/ZCR/pitch → VAD, multiple speakers
 ├─ browser-guard.ts  TAB_HIDDEN, WINDOW_BLUR, FULLSCREEN_EXIT, SCREEN_SHARE_STOP/TRACK_ENDED, CAMERA/MIC/NETWORK_LOST, COPY_PASTE
 ├─ sensor-status.ts  агрегатор SensorStatus (троттлинг 5 с)
 ├─ events/           factory (DetectorEmission → ClientProctoringEvent), EventQueue (seq, idb, ack, дедуп)
 ├─ risk/local-risk   обёртка @proctoring/risk-engine: окно событий, evaluate 1 Гц, триггер evidence
 ├─ evidence/         MediaRecorder timeslice 1 с → RingBuffer (pre/post, merge) → AES-GCM чанки в IndexedDB
 │                    → EvidenceClip (sha256, codec, duration); EvidenceRetryStore для retry-очереди приложения
 ├─ liveness.ts / identity.ts   active/passive liveness, cosine face verification
 └─ system-check.ts   runSystemCheck → формат POST /sessions/{id}/system-check
```

## Публичный API

```ts
import { createProctoringEngine, runSystemCheck } from '@proctoring/client-ai';

const engine = createProctoringEngine({
  modelsBaseUrl: '/models', sessionId, detectors, thresholds, riskProfile,
  evidence: { preSeconds: 8, postSeconds: 8, screenClips: true, audio: true },
  inference: { minFps: 2, maxFps: 10, backendPreference: ['webgpu', 'wasm', 'cpu'] },
  clockOffsetMs, modelVersions, lockdown: 'web', blockCopyPaste: true, locale: 'ru',
});
engine.on('event', (e: ClientProctoringEvent) => …);      // client_event_id, seq, event_type, source, detector,
                                                            // model_version, confidence, quality_score, severity,
                                                            // started_at, ended_at, payload
engine.on('sensor', (s: Partial<SensorStatus>) => …);
engine.on('risk', ({ score, level, rawScore, evidenceTrigger, topFactors, triggerReasons }) => …);
engine.on('evidence', (clip: EvidenceClip) => …);          // blob, mimeType, codec, durationMs, startedAt, endedAt,
                                                            // triggerAt, preSeconds, postSeconds, sha256, clientEventIds, kind
engine.on('backend', ({ backend, fallback, reason, tasks }) => …);
engine.on('error', ({ scope, message, fatal }) => …);
engine.on('calibration', ({ detector, baseline }) => …);
await engine.start({ video, audio, screen });
await engine.runIdentityCheck('face_verify', { referenceImage: blob });        // → { result, confidence, quality_score, model_version, challenge, reason }
await engine.runIdentityCheck('liveness_active', { challenge: { kind: 'blink' } });
engine.requestEvidence('proctor_request'); engine.attachScreen(stream); engine.detachScreen();
engine.reportNetwork(lost); engine.ackEvents(ackedSeq); engine.getStatus();
engine.setEnabledDetectors({ gaze_proxy: false }); engine.setProfile(profileDict);
await engine.stop();
```

Также экспортируются: `runSystemCheck(opts)`, `BrowserGuard`, `selectBackend`/`probeCapabilities`,
`AdaptiveFpsController`, `FrameLoop`, `SensorAggregator`, `EventQueue`, `EvidenceRecorder`/`RingBuffer`/
`EvidenceRetryStore`/`pickMimeType`/`sha256Hex`, `LocalRiskTracker`/`resolveRiskProfile`,
`LivenessChallenge`, `verifyEmbedding`/`cosineSimilarity`, все детекторы (`FacePresenceDetector`, …),
чистые функции (`poseFromMatrix`, `blinkFromBlendshapes`, `gazeProxy`, `frameQuality`, `computeLetterbox`,
`nms`, `decodeYoloOutput`, `analyzeFrame`, …), классы задач и `WorkerPool`.

### Конфигурация

- `detectors` — ключи `face_presence, multiple_faces, identity_drift, head_pose, gaze_proxy, phone_object,
  voice_activity, multiple_speakers, scene_quality, browser_guard, sensor_guard` (как в policy API).
- `thresholds` — `face_missing_seconds, multiple_faces_seconds, head_away_seconds, gaze_away_seconds,
  phone_confirmation_seconds, voice_activity_seconds, identity_periodic_minutes, identity_threshold` (+ необязательные
  `head_yaw_deg, head_pitch_deg, gaze_offset, object_confirm_frames, object_min_score, multiple_speakers_seconds,
  scene_quality_seconds, scene_quality_score, identity_min_quality, calibration_seconds`).
- `riskProfile` — dict профиля (`profiles.json` / `ai_profiles.config`) или `{ kind: 'balanced' }`; пусто → Balanced.
  `disabledSignals` — accommodations (ТЗ §27).
- `modelVersions` — `{ face_landmarker, object_detector, face_embedder }` → пути `models/<code>/<version>/`.

## Схема событий

- Детекторы работают эпизодами: `idle → candidate → active → close` (`EpisodeTracker`, temporal confirmation +
  гистерезис + cooldown). Одно серверное событие эмитится **при завершении эпизода** с `ended_at`; длинные
  эпизоды режутся на сегменты по 30 с (`payload.segment_index`, `payload.episode_id`). Мгновенные события
  (COPY_PASTE, SCREEN_SHARE_STOP, IDENTITY_MISMATCH) имеют `ended_at = started_at`.
- Открытый эпизод уже учитывается локальным risk (`ended_at = null`), поэтому evidence может стартовать до
  завершения события; клип получает `clientEventIds` событий окна.
- `seq` присваивается `EventQueue` (персистентно в IndexedDB, ТЗ §23); приложение вызывает
  `engine.ackEvents(acked_event_seq)` после ответа сервера. Дубликаты по `client_event_id` отбрасываются.
- `severity` берётся из каталога `packages/contracts/events.json` (в пределах `severity_range`), `source` — там же
  (`client_ai` / `client_browser` / `client_sensor`), `model_version` — по детектору из `modelVersions`
  (DSP-детекторы: `vad_dsp-1.0`, `scene_quality-1.0`; browser guard: `null`).
- Все ISO-метки формируются как `Date.now() + clockOffsetMs` (`setClockOffset` при time sync).

## Evidence (ТЗ §16)

MediaRecorder с timeslice 1000 мс на камере (+ аудио) и экране (`screenClips`). Кодек: `video/mp4;codecs=avc1`
→ `video/webm;codecs=vp9` → `vp8` (`MediaRecorder.isTypeSupported`). Чанки шифруются AES-GCM
(non-extractable ключ сессии) и хранятся в IndexedDB; окно `preSeconds` (5–10 с). Триггер — `rawScore ≥
profile.evidence_trigger`, подтверждённое high-событие или `requestEvidence()`; клип = pre + post, соседние
триггеры (≤ 3 с после конца) объединяются. Перед эмитом чанки расшифровываются, считается SHA-256, формируется
`EvidenceClip`. Первый чанк (заголовок контейнера) хранится отдельно и добавляется в начало каждого клипа —
поэтому клип воспроизводим (fMP4/WebM), а таймкоды внутри контейнера не начинаются с нуля (ограничение MediaRecorder).
Загрузку (presign → PUT/stream → complete, retry с backoff) выполняет приложение; `EvidenceRetryStore`
(`putClip/listClips/removeClip`) позволяет сохранять неотправленные клипы зашифрованными и возобновлять после перезагрузки.

## Privacy

- Видео/аудио не покидают браузер, кроме клипов evidence вокруг триггеров (ADR-001/002).
- Эмбеддинг эталона (`face_verify`) живёт только в памяти сессии (`keepReferenceEmbedding`, по умолчанию
  для periodic identity drift) и очищается при `stop()`/`clearIdentityReference()`; на диск не пишется (ТЗ §12).
- Чанки ring buffer и retry-очередь зашифрованы; ключ ring buffer не покидает вкладку, остатки прошлой загрузки
  удаляются при старте. Ключ retry-очереди хранится как non-extractable `CryptoKey` в IndexedDB (origin-изоляция).
- Low quality → `retry` при идентификации, `SCENE_QUALITY_LOW` — техническое событие, не повышает риск.

## Fallback и деградация

- WebGPU недоступен → WASM (SIMD/threads при `crossOriginIsolated`) → CPU; отражается в `SensorStatus.ai_backend/ai_fallback`
  и в `system-check` (`ai_backend`, `ai_fallback`).
- Worker/OffscreenCanvas недоступны → те же задачи выполняются в main thread.
- Модель не загрузилась → задача `unavailable`, остальные детекторы и browser guard продолжают работать; событие `error` с `fatal: true`.
- Латентность выше бюджета кадра / пропуски → снижение FPS до `minFps` (ТЗ §13: сохранение ответов не останавливается —
  движок не блокирует main thread: inference в воркерах, кадры через `ImageBitmap` transfer).
- Скрытая вкладка: сторожевой таймер продолжает цикл и таймауты детекторов; `TAB_HIDDEN` фиксируется guard'ом.

## Ограничения

- **Web-режим не гарантирует блокировку ОС** (ТЗ §14): guard фиксирует потерю фокуса/fullscreen/screen share, блокирует
  copy/paste/contextmenu только внутри страницы. Строгий lockdown — Safe Exam Browser / desktop shell (следующая версия).
- Разделение `SCREEN_SHARE_STOP` (пользователь) / `SCREEN_TRACK_ENDED` (технически) — эвристика: конец трека в течение
  2 с после `pagehide`/offline или при `detachScreen()` считается техническим.
- HEADPHONES_DETECTED требует модели с классом `headphones` (нет в COCO). MULTIPLE_SPEAKERS — слабый DSP-сигнал
  (бимодальность pitch), confidence ≤ 0.5. GAZE_AWAY — только low severity, confidence ≤ 0.6.
- Safari: MediaRecorder/WebGPU ограничены; поддерживаются актуальные Chrome/Edge, Firefox — после compatibility test (ТЗ §28).
- Точность pre/post ограничена timeslice 1 с; клип содержит на 0–1 с больше контекста с каждой стороны.

## Интеграция с apps/web

`apps/web/src/features/student/exam/proctoringAdapter.ts` импортирует пакет динамически, подписывается на
`event/sensor/risk/evidence/backend/error` и передаёт транспорт. Что важно:

- Раздавайте `models/` (см. `models/README.md`, `scripts/fetch-models.sh`) по `VITE_MODELS_BASE_URL`; для
  многопоточного WASM нужны COOP/COEP (уже в `vite.config.ts`).
- Воркеры создаются как `new Worker(new URL('./vision.worker.js', import.meta.url), { type: 'module' })` — Vite
  собирает их автоматически (`worker.format = 'es'`).
- После `POST /sessions/{id}/events` вызывайте `engine.ackEvents(res.acked_event_seq)`, чтобы очистить
  персистентную очередь; при reload передайте `initialSeq = session.last_event_seq`.
- `runIdentityCheck('face_verify')` без модели embedder возвращает `{ result: 'retry', reason: 'model_unavailable' }` —
  приложение должно уметь перевести проверку на проктора/сервер. Ответ содержит `model_version`, `confidence`,
  `quality_score`, `timestamp` (ТЗ §12) для `POST /sessions/{id}/identity`.
- `runSystemCheck({ ping })` → тело `POST /sessions/{id}/system-check` (поля `camera/mic/browser/screen/network/performance`,
  `ai_backend`, `ai_fallback`, `passed`, `client_info`).
- Heartbeat берёт `engine.getStatus().sensors`; `SensorStatus.quality` = `{ lighting, blur, fps }` последнего кадра.

## Скрипты

```
npm run build       # tsc -p tsconfig.build.json → dist/ (ESM + d.ts, воркеры в dist/workers)
npm test            # vitest (jsdom + fake-indexeddb + WebCrypto)
npm run typecheck   # tsc --noEmit
npm run lint        # eslint (в src/ запрещены Node API — пакет только для браузера/Worker)
./scripts/fetch-models.sh [dir]
```
