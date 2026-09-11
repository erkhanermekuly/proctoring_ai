# Model cards клиентских AI-моделей (ТЗ §13, §32, §37; `apps/api/app/bootstrap.py::ensure_ai_models`)

Реестр моделей хранится в `ai_models` / `ai_model_versions` (ADR-007); версии фиксируются в каждой сессии (`exam_sessions.model_versions`, ADR-014) и в каждом событии (`proctoring_events.model_version`). Все модели исполняются **в браузере студента** (ADR-001) с backend WebGPU → WASM → CPU (ADR-004); артефакты раздаются с `/models/{code}/{version}` и имеют `sha256` в реестре. Метрики в bootstrap заданы как `null` — они заполняются по [протоколу оценки](evaluation-protocol.md) после измерения на валидационных наборах организации и не должны заявляться до измерения.

Общие ограничения всех моделей: единичный сигнал не является доказательством нарушения (§1); результаты интерпретируются только через Risk Engine с temporal confirmation (ADR-013) и human review (ADR-003); низкое качество кадра снижает confidence, а не повышает риск (§15).

---

## 1. `face_landmarker` — MediaPipe Face Landmarker

| Поле | Значение |
|---|---|
| Название | MediaPipe Face Landmarker |
| `task` | `face` |
| Vendor / runtime | Google MediaPipe / `mediapipe` (Tasks Vision, WASM + WebGPU delegate) |
| Версия (bootstrap) | `face_landmarker-v1.0` |
| Назначение | Обнаружение лица и лицевых landmarks; оценка head pose (yaw/pitch/roll); blink/blendshapes для liveness и gaze proxy; scene quality (положение лица в кадре) |
| Детекторы-потребители | `face_presence` (FACE_MISSING), `multiple_faces` (MULTIPLE_FACES), `head_pose` (HEAD_AWAY), `gaze_proxy` (GAZE_AWAY, слабый сигнал), active liveness (blink / turn / look) |
| Вход | Кадр видео камеры (RGBA, ~640×480, 2–10 FPS); ROI лица |
| Выход | Список лиц: bbox, 478 landmarks, blendshapes, матрица позы → события с `confidence` (score детектора), `quality` (освещённость, размер лица, blur), yaw/pitch/roll в `payload` |
| Пороги (шаблон политики) | `face_missing_seconds=3`, `head_away_seconds=4`, `gaze_away_seconds=6`, `multiple_faces_seconds=1.5`; углы head pose — индивидуальная калибровка при system check (§13) |
| Метрики §37 | Precision / Recall / F1 / FPR / FNR по событиям FACE_MISSING, MULTIPLE_FACES, HEAD_AWAY, GAZE_AWAY; latency WebGPU vs WASM; FPS по классам устройств — **не измерены** (`metrics: null`) |
| Ограничения (`limitations`) | «Лицо, landmarks, head pose, blink; чувствителен к освещению и маскам». Дополнительно: очки с бликами, сильный контровой свет, частичное перекрытие рукой, широкоугольные камеры ноутбуков искажают углы; gaze — только proxy по landmarks, без калибровки ненадёжен |
| Bias-риски | Различия точности landmarks по тону кожи и при головных уборах/религиозной одежде; возрастные группы; люди с особенностями лица/мимики. Меры: `SCENE_QUALITY_LOW` и quality-взвешивание, accommodations (отключение gaze/head rules, §27), fairness-оценка по подгруппам (§37), human review |
| Данные обучения | Внешняя предобученная модель Google; данные организации для обучения не используются |

## 2. `face_embedder` — Face Embedder (verification)

| Поле | Значение |
|---|---|
| Название | Face Embedder (verification) |
| `task` | `identity` |
| Vendor / runtime | ONNX (модель класса ArcFace/MobileFaceNet) / `onnxruntime-web` |
| Версия | `face_embedder-1.0` |
| Назначение | Сравнение лица с эталонным фото при старте (`face_verify`) и периодически (`periodic`, каждые `identity_periodic_minutes=10`) — §12 |
| Детекторы | `identity_drift` (IDENTITY_MISMATCH), identity check |
| Вход | Выровненный кроп лица 112×112 (по landmarks `face_landmarker`); эталон — `users.reference_photo_media_id` |
| Выход | Эмбеддинг 512-d; косинусное сходство → `confidence`; `quality_score` кадра; результат `passed | failed | retry` относительно `threshold` (0.6 в шаблоне, настраивается) с `model_version`, `timestamp` |
| Правила | При низком качестве (освещение, blur) — `retry`, а не нарушение (§12); эмбеддинги не сохраняются, если `store_biometric_template=false` (по умолчанию) |
| Метрики §37 | TAR@FAR (например, TAR при FAR = 0.1 %), FNMR/FMR по подгруппам, Precision/Recall IDENTITY_MISMATCH — **не измерены** |
| Ограничения | «Сравнение с эталонным фото; порог настраивается; не для расовой/возрастной классификации». Дополнительно: старое/низкокачественное эталонное фото, изменения внешности (борода, очки, макияж), близнецы; уязвимость к презентационным атакам без liveness |
| Bias-риски | Известные различия FMR/FNMR по демографическим группам у face recognition; требование фиксировать FMR/FNMR по подгруппам и не использовать модель для любых иных целей (purpose limitation §22); порог — per-organization; отказ верификации всегда ведёт к повтору/ручной проверке, а не к санкции |
| Правовое | Биометрия — только при организационной необходимости и согласии (`biometric_consent_at`, scope `biometric`), раздельное право `biometrics:read` |

## 3. `object_detector` — Object Detector (phone / book / device / headphones)

| Поле | Значение |
|---|---|
| Название | Object Detector (phone/book/device/headphones) |
| `task` | `object` |
| Vendor / runtime | ONNX (YOLO-класс, nano/small) / `onnxruntime-web` |
| Версия | `object_detector-1.0` |
| Назначение | Обнаружение телефона, книги/бумаги, второго устройства (ноутбук/планшет/монитор), наушников — §13 |
| Детекторы | `phone_object` → PHONE_DETECTED (high), BOOK_PAPER_DETECTED (medium/high), SECOND_DEVICE_DETECTED (medium/high), HEADPHONES_DETECTED (low/medium) |
| Вход | Кадр камеры, letterbox 320–640 px, 2–5 FPS (адаптивно) |
| Выход | bbox, класс, score → событие после temporal confirmation (`phone_confirmation_seconds=2`, `confirmation_seconds` 2–3 с в профилях); `confidence` = средний score по треку, `quality` — размер/резкость объекта; `payload {bbox, frames, fps}` |
| Правила | Не подтверждается по одному кадру (§13, §29); объединение соседних детекций в один incident (merge gap); разрешённые материалы (`exams.allowed_materials`, например «чистый лист бумаги») понижают severity BOOK_PAPER_DETECTED по политике |
| Метрики §37 | Precision / Recall / F1 / FPR / FNR по классам; событийная и сессионная точность; эффект temporal confirmation (single-frame vs confirmed) — **не измерены** |
| Ограничения | «Требует temporal confirmation; ложные срабатывания на схожие предметы». Дополнительно: калькулятор/пульт/кошелёк ≈ телефон; тетрадь ≈ книга; отражения в очках; объекты на границе кадра; мелкие объекты на низком разрешении |
| Bias-риски | Условия съёмки (низкая освещённость в общежитиях, бюджетные камеры) чаще у отдельных групп студентов → неравномерный FPR; мера — quality-взвешивание, профили Low/Balanced, human review, анализ FPR по классам устройств |

## 4. `voice_activity` — WebAudio VAD

| Поле | Значение |
|---|---|
| Название | WebAudio VAD |
| `task` | `audio` |
| Vendor / runtime | internal / `webaudio` (AudioWorklet, энергетический + спектральный VAD) |
| Версия | `vad-1.0` |
| Назначение | Наличие речи и её длительность (§13); опциональная эвристика нескольких говорящих |
| Детекторы | `voice_activity` → VOICE_ACTIVITY (low/medium); `multiple_speakers` → MULTIPLE_SPEAKERS (medium/high, по умолчанию выключен в шаблонах) |
| Вход | PCM микрофона 16 кГц, фреймы 20–30 мс |
| Выход | Вероятность речи по фрейму → сегменты речи с `started_at/ended_at`; `confidence` — доля речевых фреймов, `quality` — SNR; `payload {rms, snr, segments}`. Аудио на сервер не передаётся (кроме evidence-клипов) |
| Пороги | `voice_activity_seconds=1` (политика), `confirmation_seconds=1.0`, saturation 20 с; multiple_speakers — 3 с |
| Метрики §37 | Precision / Recall VOICE_ACTIVITY на размеченных сессиях; FPR при фоновом шуме; эффект калибровки шума при system check — **не измерены** |
| Ограничения | «Энергетический VAD; не распознаёт речь; multiple speakers — слабый эвристический сигнал». Дополнительно: не отличает речь студента от телевизора/соседей; чтение вслух вопросов — легитимная речь; шумоподавление ОС/браузера искажает сигнал |
| Bias-риски | Студенты в шумной среде (общежитие, семья) получают больше VOICE_ACTIVITY; студенты с особенностями речи/дыхания; мера — низкий вес (0.1–0.3), technical `SCENE_QUALITY_LOW`, accommodations, human review |

## 5. `scene_quality` — Scene Quality

| Поле | Значение |
|---|---|
| Название | Scene Quality |
| `task` | `pose` (значение в реестре bootstrap; фактически — оценка качества сцены) |
| Vendor / runtime | internal / `webaudio` (значение в реестре; фактически — лёгкие CV-метрики на canvas/WebGL, без нейросети) |
| Версия | `scene-1.0` |
| Назначение | Освещённость, blur, FPS, dropped frames (§13) → `quality_score` для всех событий и техническое событие SCENE_QUALITY_LOW |
| Детекторы | `scene_quality` → SCENE_QUALITY_LOW (technical, low) |
| Вход | Кадр камеры (downscale 160×120), статистика pipeline (FPS, задержка inference) |
| Выход | `lighting` (0..1, средняя яркость/контраст), `blur` (0..1, дисперсия Лапласиана), `fps`, `dropped_frames` → `SensorStatus.quality {lighting, blur, fps}`; событие при `quality < min_quality` дольше 5 с |
| Правила | Используется только для **снижения** confidence других событий (§15: низкое качество ≠ риск) и для подсказок студенту («улучшите освещение») в нейтральной форме (§27) |
| Метрики §37 | Корреляция `quality_score` с ошибками детекторов; доля сессий с fallback/низким FPS по классам устройств; CPU/GPU load — **не измерены** |
| Ограничения | «Освещённость/blur/FPS; используется для снижения confidence». Эвристики не учитывают цветовую температуру и HDR; FPS зависит от нагрузки других вкладок |
| Bias-риски | Косвенно защищает от bias: сигналы при плохих условиях съёмки обесцениваются, а не наказываются |

---

## Обновление версий

1. Новая версия → строка `ai_model_versions` (`version`, `artifact_url`, `sha256`, `supported_backends`, `metrics` по протоколу §37, `thresholds`, `released_at`, `notes`), `is_active=true` снимается со старой версии.
2. Действующие сессии продолжают работать со своими `model_versions` (ADR-014); клиент загружает активную версию при system check.
3. Изменение порогов детекторов — через политику/профиль (новая версия), не через артефакт.
4. Model card обновляется в этом файле и в `ai_models.limitations`; метрики публикуются вместе с датасетом и датой измерения.
