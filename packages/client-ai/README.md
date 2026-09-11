# @proctoring/client-ai

Client AI платформы онлайн-прокторинга: локальный анализ видео и звука в браузере студента. Логика нарушений —
порт **OpenProctorAI 1:1** (ADR-022): face-api.js + COCO-SSD, проверка раз в секунду, мгновенные нарушения с
дебаунсом, предупреждения студенту, evidence 15 с до и 5 с после каждого нарушения.

По ТЗ остаются: контроль браузера (§14), сенсоры, офлайн-очередь событий с `seq`/ack (§23), шифрованный ring buffer
evidence (§16), system check (§7). На сервер уходят события, метаданные и клипы вокруг нарушений — не видеопоток
(ADR-001, ADR-002). Отступления от ТЗ перечислены в ADR-022.

## Архитектура

```
apps/web (proctoringAdapter.ts) ── createProctoringEngine(config) ── ProctoringEngine
   │  on('event')    → EventSender → POST /sessions/{id}/events (батчи, seq, ack)
   │  on('evidence') → EvidenceUploader → presign → PUT/stream → complete
   │  on('warning')  → плашка «AI-мониторинг» / предупреждение у превью камеры
   │  on('sensor')   → heartbeat / SensorBar;  on('backend'), on('error')
ProctoringEngine (engine.ts)
 ├─ openproctor/models.ts      face-api (@vladmandic, веса face-api.js 0.22.2) + COCO-SSD mobilenet_v2 на одном TF.js 4.22 (WebGL → CPU)
 ├─ openproctor/monitor.ts     OpenProctorMonitor — цикл 1 с: предметы (раз в 2 с) → снимок → сверка лица → несколько лиц → взгляд
 ├─ openproctor/probes.ts      снимок (≤ 960, JPEG 0.9), 4 прохода COCO-SSD, сверка дескрипторов, blink-liveness
 ├─ openproctor/objects-worker.ts  COCO-SSD в Web Worker (4 прохода вне основного потока) + objects-client.ts
 ├─ openproctor/objects.ts     PHONE_RULES (наблюдение/срабатывание), окно 6.5 с, dedup IoU 0.4
 ├─ openproctor/face.ts        geometry: EAR, headOffset/eyeOffset, евклидово расстояние
 ├─ openproctor/sensitivity.ts слайдеры 0–100 → пороги и дебаунсы (deriveRuntimeSensitivityThresholds)
 ├─ openproctor/audio.ts       NoiseMonitor: AnalyserNode, RMS каждые 500 мс
 ├─ openproctor/violations.ts  тип OpenProctorAI → событие каталога, тексты предупреждений
 ├─ browser-guard.ts           TAB_HIDDEN, WINDOW_BLUR, FULLSCREEN_EXIT, SCREEN_SHARE_STOP/TRACK_ENDED, CAMERA/MIC/NETWORK_LOST, COPY_PASTE
 ├─ events/                    DetectorEmission → ClientProctoringEvent, EventQueue (seq, IndexedDB, ack, дедуп)
 ├─ evidence/                  MediaRecorder timeslice 1 с → RingBuffer (pre/post, merge) → AES-GCM в IndexedDB → EvidenceClip
 └─ system-check.ts            runSystemCheck → формат POST /sessions/{id}/system-check
```

## Публичный API

```ts
import { createProctoringEngine, runSystemCheck } from '@proctoring/client-ai';

const engine = createProctoringEngine({
  modelsBaseUrl: '/models', sessionId, detectors, sensitivity,   // requirements.sensitivity — из политики
  modelVersions, clockOffsetMs, blockCopyPaste, initialSeq,
  monitoring: false,                                              // включить на экране экзамена
});
engine.on('event', (e) => …);      // мгновенные события: payload.op_type / op_severity / details
engine.on('warning', (w) => …);    // { active, code, message, hints, holdUntil }
engine.on('evidence', (clip) => …);
await engine.start({ video, audio, screen });
await engine.runIdentityCheck('liveness_active');                          // моргание/движение за 4.5 с
await engine.runIdentityCheck('face_verify', { referenceImage: blob });    // → { result, confidence: 1 − distance, distance, … }
engine.setMonitoring(true);        // экзамен начался
await engine.setIdentityReference(blob);   // эталон после перезагрузки страницы
engine.requestEvidence('proctor_request'); engine.reportNetwork(lost); engine.ackEvents(seq); engine.getStatus();
await engine.stop();
```

### Конфигурация

- `detectors` — ключи политики. Ветки монитора: `phone_object` → предметы; `multiple_faces`; `face_presence` →
  `face_missing`; `identity_drift` → `face_substitution`; `gaze_proxy` → взгляд (нос и глаза); `voice_activity` → шум.
  `head_pose`, `multiple_speakers`, `scene_quality` принимаются, но отдельно не используются.
- `sensitivity` — `gaze_sensitivity`, `head_movement_sensitivity`, `phone_detection_sensitivity`,
  `multiple_person_sensitivity`, `audio_sensitivity`, `tab_switch_sensitivity` (0–100), `object_confidence`
  (0.10–0.85), `detect_noise`. По умолчанию 55/55/60/65/55/70, 0.25, true.
- `modelVersions` — `{ face_api, coco_ssd }` → пути `models/<code>/<version>/`.

## Нарушения

| OpenProctorAI | Событие | confidence | severity_score (сервер) | Дебаунс |
|---|---|---|---|---|
| `phone_detected` | PHONE_DETECTED | score | 4 | `objectViolationDebounceMs` |
| `object_detected` | BOOK_PAPER_DETECTED | score | 1 | то же |
| `multiple_faces` | MULTIPLE_FACES | 0.95 | 5 | `multipleFacesViolationDebounceMs` |
| `face_substitution` | IDENTITY_MISMATCH | 0.8 | 5 | 10 с |
| `face_missing` | FACE_MISSING | 0.5 | 4 | 10 с |
| `gaze_away` | GAZE_AWAY | 0.6 | 1 | `gazeViolationDebounceMs` |
| `voice_detected` | VOICE_ACTIVITY | 0.7 | 3 | `audioViolationDebounceMs` |
| `tab_switch` | TAB_HIDDEN / WINDOW_BLUR | 0.95 | 2 | `tabSwitchDebounceMs` |

События мгновенные (`started_at = ended_at`, `payload.phase = 'instant'`), кроме вкладки: эпизод TAB_HIDDEN /
WINDOW_BLUR засчитывается при начале (вне дебаунса) и отправляется с длительностью при возврате. Вне мониторинга
(`monitoring: false`) события не ставятся в очередь.

## Evidence

Каждое нарушение запускает клип камеры **15 с до + 5 с после** (без звука и экрана, 900 кбит/с, WebM H.264 → VP8),
соседние триггеры (≤ 3 с) объединяются. Чанки шифруются AES-GCM и хранятся в IndexedDB; перед эмитом считается
SHA-256. Загрузку выполняет приложение.

## Ограничения

- Web-режим не гарантирует блокировку ОС (ТЗ §14).
- COCO-SSD путает похожие предметы; `remote/mouse/keyboard/tv` засчитываются как телефон — поведение OpenProctorAI.
- Без эталонного фото сверка во время экзамена сводится к проверке наличия лица.
- COCO-SSD работает в Web Worker (`openproctor/objects-worker.ts`, при недоступности — основной поток); если ответ
  не пришёл за 1.5 с, проверка лица не ждёт, предметы обрабатываются следующей проверкой. face-api — в основном
  потоке: без WebGL отклик страницы до ~2 с (замер ADR-022, «Последствия»).
- face-api.js 0.22.2 заменён форком @vladmandic/face-api: оригинал несёт tfjs-core 1.7 и конфликтует с COCO-SSD
  (общий глобальный движок TF.js) — одна из моделей не загружается.

## Скрипты

```
npm run build       # tsc -p tsconfig.build.json → dist/
npm test            # vitest (jsdom + fake-indexeddb + WebCrypto)
npm run typecheck
npm run lint
./scripts/fetch-models.sh [dir]
```
