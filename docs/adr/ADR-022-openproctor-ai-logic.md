# ADR-022: AI-логика прокторинга по образцу OpenProctorAI (1:1)

| Поле | Значение |
|---|---|
| Статус | Принято |
| Дата | 2026-09-11 |
| ТЗ | §1, §2, §3, §5, §6.1, §12, §13, §15, §16, §22, §27 |
| Заменяет | ADR-013 (семантика R(t) для session risk и локального risk), ADR-020 (MobileFaceNet + Platt-калибровка) |
| Дополняет | ADR-003 (авто-вердикт — рекомендация, решение за человеком) |

## Контекст

Заказчик решил, что AI-прокторинг платформы должен работать так же, как в эталонном проекте **OpenProctorAI**
(`/home/admproctor/OpenProctorAI`), один в один, даже там, где это расходится с ТЗ. Решение принято после того,
как расхождения с ТЗ были перечислены (см. «Отступления от ТЗ» ниже). До этого решения Client AI был реализован
по ТЗ: MediaPipe Face Landmarker + YOLO ONNX + MobileFaceNet в воркерах, эпизоды с temporal confirmation,
локальный и серверный risk по формуле R(t) (ADR-013).

Эталон — реальный экзаменационный путь OpenProctorAI:

- `frontend/src/components/student/StudentDashboard.tsx` — цикл проверки, аудио, вкладки, evidence, verifyFaceId;
- `frontend/src/services/cocoSsdService.ts`, `frontend/src/utils/proctoringSensitivity.ts`;
- `backend/app/services/ai_analyzer.py` (вердикт), `backend/app/api/endpoints/proctoring.py` (`calculate_severity`).

Модули `useProctoring`, `useYOLO`, `useMediaPipe`, `riskEngine.ts`, `ai.worker.ts`, `WebcamDetector` в экзамене
OpenProctorAI не участвуют (мёртвый код) и **не** переносятся.

Вместе с решением «1:1» заказчик выбрал:

1. очередь инцидентов и review проктора Proctor **остаются** — каждое нарушение сразу попадает в очередь;
2. чувствительность хранится **в политике** и фиксируется на старте сессии (ADR-007, ADR-014), без live-sync
   глобальных настроек каждые 10 с, как в OpenProctorAI;
3. LLM-вердикт (OpenAI/Gemini) **не переносится**: он отправляет ФИО, экзамен и нарушения во внешнее облако,
   что противоречит on-premise (ТЗ §2).

## Решение

### Клиент (`packages/client-ai/src/openproctor/`)

Модели: **face-api** (TinyFaceDetector, 68 landmarks, FaceRecognitionNet — веса face-api.js 0.22.2) и **COCO-SSD
mobilenet_v2** на одном движке TF.js 4.22 (WebGL → CPU). Файлы раздаются локально `/models/face_api/<версия>/`,
`/models/coco_ssd/<версия>/` (`scripts/fetch-models.sh`); в отличие от OpenProctorAI, COCO-SSD не загружается с CDN Google.

Библиотека face-api — форк **@vladmandic/face-api 1.7.15** (тот же API, сети и файлы весов, что у face-api.js 0.22.2).
Оригинальный face-api.js несёт свой tfjs-core 1.7, а оба tfjs-core хранят движок в одном глобальном слоте
(`_tfengine`): кто загрузился первым, тот и занимает движок, и вторая модель ломается — на стенде COCO-SSD падал с
«t.incRef is not a function», телефон не детектировался. Форк работает на общем TF.js 4.22 с COCO-SSD.

`OpenProctorMonitor` — цикл раз в секунду без наложения проверок, порядок веток как в SD:1696-1888:

| Шаг | Логика OpenProctorAI |
|---|---|
| Предметы, раз в 2 с | COCO-SSD в 4 прохода: весь кадр, центр 62 %, верх-право и верх-лево 55 % (телефон у уха); dedup IoU 0.4; фильтр `objectConfidence` (0.25). Если с видео пусто — повтор по снимку |
| Правило телефона | классовые пороги «наблюдение / срабатывание» × множители слайдера: `cell phone` 0.08/0.10, `remote` 0.14/0.18, `mouse` 0.16/0.20, `keyboard`/`book`/`tv` 0.18/0.24; окно 6.5 с; срабатывание, если maxScore ≥ trigger или ≥ 2 наблюдений. `remote/mouse/keyboard/tv` засчитываются как телефон, `book` — как `object_detected` |
| Снимок | камера, ширина ≤ 960, JPEG 0.9 |
| Сверка лица | TinyFaceDetector 160/0.4 + дескриптор; совпадение при евклидовом расстоянии < 0.6 |
| Несколько лиц | `detectAllFaces` 224/порог слайдера; предупреждение 3.5 с |
| Лицо не подтверждено | первые 5 с — grace; телефон виден ≤ 8 с назад → нарушение «телефон» (приоритет телефона 7–8 с); иначе `face_missing` / `face_substitution`, дебаунс 10 с |
| Взгляд | `headOffset` (нос) и `eyeOffset` (глаза) относительно центра челюсти; предупреждение 2.5 с |
| Шум / голос | AnalyserNode fftSize 512, раз в 500 мс RMS > порога |
| Вкладка / фокус | TAB_HIDDEN / WINDOW_BLUR засчитываются вне дебаунса `tabSwitchDebounceMs`; предупреждение 4.5 с |

Слайдеры 0–100 (`gaze`, `head_movement`, `phone_detection`, `multiple_person`, `audio`, `tab_switch`) переводятся
в пороги и дебаунсы формулами `deriveRuntimeSensitivityThresholds` (lerp) без изменений. Значения по умолчанию:
55, 55, 60, 65, 55, 70; `object_confidence` 0.25; `detect_noise` true.

Каждое нарушение — **мгновенное событие** каталога (`started_at = ended_at`) с `payload.op_type` (исходный тип
OpenProctorAI), `payload.op_severity` и `details`; сразу ставится в очередь событий и запускает evidence.
Студент видит плашку, как в OpenProctorAI: зелёная «AI-мониторинг» или красная с текстом предупреждения, плюс
подсказки детектора предметов («cell phone 42%»).

| OpenProctorAI | Событие Proctor | confidence | severity_score |
|---|---|---|---|
| `phone_detected` | PHONE_DETECTED | score детекции | 4 |
| `object_detected` (книга) | BOOK_PAPER_DETECTED | score | 1 |
| `multiple_faces` | MULTIPLE_FACES | 0.95 | 5 |
| `face_substitution` | IDENTITY_MISMATCH | 0.8 | 5 |
| `face_missing` | FACE_MISSING | 0.5 | 4 |
| `gaze_away` | GAZE_AWAY | 0.6 | 1 |
| `voice_detected` | VOICE_ACTIVITY | 0.7 | 3 |
| `tab_switch` | TAB_HIDDEN / WINDOW_BLUR | 0.95 | 2 |

Evidence: на каждое нарушение — клип камеры (без звука и экрана) **15 с до + 5 с после**, 900 кбит/с,
WebM H.264 → VP8. Шифрованный ring buffer, заголовок контейнера, слияние соседних триггеров и загрузка через
presigned URL остаются (ADR-017): это надёжнее single-flight OpenProctorAI и к AI-логике не относится.

Идентификация перед экзаменом — в порядке OpenProctorAI: blink-liveness (EAR < 0.28 → открытие или смещение
лица > 6 px за 4.5 с), затем сверка с эталонным фото (дескриптор 160/0.5 против снимка 160/0.4, < 0.6).
`confidence = 1 − расстояние`, поэтому порог политики по умолчанию — **0.4** (⇔ расстояние < 0.6).

Мониторинг включается **только на экране экзамена** (`setMonitoring`), как `view === 'exam'` в OpenProctorAI:
до IN_PROGRESS сервер события не принимает, а 409 закрывал отправку событий на всю сессию.

### Сервер (`apps/api`)

- `severity_score` события считает сервер по типу, как `calculate_severity` OpenProctorAI; клиенту не доверяем;
  технические события — 0.
- Session risk = `max(min(100, n·20), min(100, Σseverity·5)) / 100`; уровни: high ≥ 0.6, medium ≥ 0.3
  (как в MonitoringModule OpenProctorAI). `n` и `Σ` — по академическим событиям без событий отклонённых
  человеком инцидентов.
- Инциденты по-прежнему группируются (review проктора остаётся), но без temporal confirmation — мгновенное
  нарушение сразу создаёт или дополняет инцидент NEEDS_REVIEW.
- Вердикт по окончании сессии — порт `ExamAnalyzer`: `effective = Σseverity или n·2`; 0 и процент ≥ проходного →
  `passed`; 0 → `failed`; ≤ 5 → `suspicious`; ≤ 10 → `warning`; иначе `violation`. Проходной балл —
  `exam.pass_score_percent`, иначе 70 (как в OpenProctorAI). Итог — в `exam_sessions.verdict` и `ai_summary`;
  жизненный цикл сессии (§35) не меняется (вместо статуса `flagged` — поле).
- Человек переопределяет вердикт: «Засчитать» / «Аннулировать» с обязательной причиной (аудит). Пересчёт никогда
  не затирает решение человека. Студент видит только факт аннулирования; AI-вердикт и risk ему не показываются.

## Отступления от ТЗ (приняты заказчиком)

| ТЗ | Требование | Как теперь |
|---|---|---|
| §6.1 | Client AI: ONNX Runtime Web, MediaPipe, WebGPU | face-api (@vladmandic) + COCO-SSD на TF.js 4, WebGL → CPU |
| §13 | Worker pool, адаптивные 2–10 FPS | face-api — основной поток, COCO-SSD — Web Worker; фиксированно 1 с / 2 с / 0.5 с |
| §13 | Телефон не подтверждается по одному кадру | один кадр с score ≥ trigger засчитывается сразу |
| §13 | Gaze proxy — только слабый вспомогательный сигнал, индивидуальная калибровка | взгляд — полноценное нарушение, без калибровки |
| §15 | R(t) с qᵢ и γᵢⱼ, профили Low/Balanced/Strict, «risk не простая сумма» | формула count·20 / Σseverity·5; профили R(t) не применяются |
| §15 | Низкое качество снижает confidence | качество кадра не учитывается |
| §16 | До события 5–10 с | 15 с до события |
| §1, §5 | Решение принимает человек | авто-вердикт — рекомендация; дисциплинарное решение (аннулирование) — только человек |

## Допущения

- Без эталонного фото (его нет в профиле) монитор проверяет только наличие лица: в OpenProctorAI в этом случае
  шла серверная сверка, недоступная студенту (403), и цикл никогда не доходил до проверки взгляда.
- Отсутствие лица на снимке при идентификации — `retry` (не попытка), несовпадение — `failed`.
- `multiple_speakers` и `scene_quality` принимаются в политиках для совместимости, но логикой не используются.
- Ветку взгляда (смещение носа и глаз) включает `gaze_proxy`; `head_pose` отдельно не используется. Сервер учитывает
  GAZE_AWAY только при включённом `gaze_proxy`, поэтому accommodation, отключающая его, убирает и проверку, и предупреждения.

## Последствия

- **Производительность (проверено на стенде, 4 ядра CPU, без GPU).** В основном потоке, как в OpenProctorAI,
  4 прохода COCO-SSD на CPU (без WebGL) блокировали страницу на 50–64 с — ввод и автосохранение стояли (ТЗ §13
  требует обратного). Поэтому COCO-SSD вынесен в Web Worker (`objects-worker.ts`) с той же логикой проходов; если
  воркер не успевает за 1.5 с, проверка лица не ждёт, а результат по предметам обрабатывается следующей проверкой
  (на устройствах с WebGL — поведение 1:1). После этого без WebGL задержка отклика страницы p50 1.2 с, максимум
  2.0 с — это face-api в основном потоке; с WebGL заметно меньше. Следующий шаг при необходимости — face-api в воркер.

- Больше ложных срабатываний, чем при temporal confirmation (например, клавиатура в кадре = «телефон») —
  это поведение OpenProctorAI, перенесённое сознательно; review проктора и override вердикта остаются.
- MediaPipe, onnxruntime-web, модели `face_landmarker` / `object_detector` / `face_embedder`, воркеры, EpisodeTracker
  для AI-детекторов и локальный R(t) удалены из `@proctoring/client-ai`.
- Модели ~72 МБ (COCO-SSD mobilenet_v2 65 МБ) раздаются из инфраструктуры заказчика и кэшируются браузером.
