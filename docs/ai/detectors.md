# Детекторы клиентского AI-прокторинга (ТЗ §13, §14)

Все детекторы работают в браузере студента в Web Worker / Worker Pool (ADR-001), backend WebGPU → WASM/CPU (ADR-004), адаптивная частота 2–10 FPS (`policy.inference {min_fps: 2, max_fps: 10}`). Результат детектора — событие `ClientProctoringEvent` (`detector, model_version, confidence, quality_score, severity, started_at/ended_at, payload`) по каталогу [event-catalog.md](event-catalog.md); интерпретация — Risk Engine ([risk-engine.md](risk-engine.md)); решение — человек (ADR-003).

## Сводная таблица

| Детектор (`detector`) | Требование §13 | События | Модель ([model-cards](model-cards.md)) | Пороги политики (`thresholds`, шаблон HYBRID) | Confirmation (`profiles.json`) | Включён в режимах |
|---|---|---|---|---|---|---|
| `face_presence` | наличие лица, длительность отсутствия, quality | FACE_MISSING (medium) | face_landmarker | `face_missing_seconds: 3` | 3.0 с | все, кроме MANUAL |
| `multiple_faces` | 2+ лиц с temporal confirmation | MULTIPLE_FACES (high) | face_landmarker | `multiple_faces_seconds: 1.5` | 1.5 с | все, кроме MANUAL |
| `identity_drift` | периодическая проверка личности, если включено | IDENTITY_MISMATCH (high) | face_embedder | `identity_periodic_minutes: 10`, `identity_threshold: 0.6` | 0 с (дискретный результат) | HYBRID, FULL_AI, RECORDED_REVIEW |
| `head_pose` | yaw/pitch/roll, длительный поворот | HEAD_AWAY (low/medium) | face_landmarker | `head_away_seconds: 4`; углы — индивидуальная калибровка | 4.0 с | HYBRID, FULL_AI, RECORDED_REVIEW |
| `gaze_proxy` | только слабый вспомогательный сигнал | GAZE_AWAY (low) | face_landmarker (blendshapes/iris) | `gaze_away_seconds: 6` | 6.0 с | выключен по умолчанию (`gaze_proxy: false`); w = 0 в Low |
| `phone_object` | телефон, книга, бумага, ноутбук/второе устройство, наушники; не по одному кадру | PHONE_DETECTED (high), BOOK_PAPER_DETECTED (medium/high), SECOND_DEVICE_DETECTED (medium/high), HEADPHONES_DETECTED (low/medium) | object_detector | `phone_confirmation_seconds: 2` | phone 2.0, book_paper 2.0, second_device 2.0, headphones 3.0 с | все, кроме MANUAL |
| `voice_activity` | наличие речи и длительность | VOICE_ACTIVITY (low/medium) | voice_activity (VAD) | `voice_activity_seconds: 1` | 1.0 с | все, кроме MANUAL |
| `multiple_speakers` | опциональная оценка постороннего разговора | MULTIPLE_SPEAKERS (medium/high) | voice_activity (эвристика) | — | 3.0 с | выключен по умолчанию |
| `scene_quality` | lighting, blur, FPS, dropped frames | SCENE_QUALITY_LOW (technical, low) | scene_quality | `min_quality` профиля (0.3 Balanced) | 5.0 с | все режимы |
| `browser_guard` (§14) | контроль браузера/экрана | TAB_HIDDEN (medium), WINDOW_BLUR (low/medium), FULLSCREEN_EXIT (medium), SCREEN_SHARE_STOP (high), SCREEN_TRACK_ENDED (technical), COPY_PASTE (medium, в запрещённых режимах) | без модели — Browser API | `browser {require_fullscreen, require_screen_share, block_copy_paste, lockdown: web}` | 0 с (дискретные) | все режимы |
| `sensor_guard` (§14) | состояние устройств и сети | CAMERA_LOST (technical/high), MIC_LOST (technical), NETWORK_LOST (technical) | без модели — MediaStreamTrack `ended/mute`, `navigator.onLine`, heartbeat | — | 0 с | все режимы |
| `manual` | ручной incident проктора (§9) | PROCTOR_MANUAL (severity задаётся) | — | — | 0 с | все режимы |

Набор детекторов задаётся политикой `proctoring_policies.detectors` и может переопределяться экзаменом (`exams.detectors`, §8) и accommodations (`disabled_signals`, §27 — например отключение gaze/head rules).

## Описание детекторов

### face_presence / multiple_faces
Face Landmarker выдаёт список лиц с score. `face_presence`: если лиц 0 в течение ≥ `face_missing_seconds` (с учётом качества кадра — при `quality < min_quality` таймер не стартует, а формируется подсказка «улучшите освещение») — событие FACE_MISSING с `started_at` = первый кадр без лица; `ended_at` — при возвращении лица. `multiple_faces`: ≥ 2 лиц с score выше порога устойчиво ≥ 1.5 с (скользящее окно, допускается пропуск отдельных кадров) → MULTIPLE_FACES; `payload {faces: n, min_face_size}`. Лица на фотографиях/постерах — известный источник FP → `quality` учитывает размер и движение.

### identity_drift
Каждые `identity_periodic_minutes` (и при FACE_MISSING > 30 с) выполняется сравнение эмбеддинга текущего лица с эталоном (`face_verify` при старте). Сходство ниже `identity_threshold` при достаточном качестве → IDENTITY_MISMATCH (`confidence` = 1 − similarity, `payload {similarity, threshold}`); при низком качестве — повтор через 30 с, а не событие (§12). Результаты сохраняются в `identity_checks (check_type=periodic)`.

### head_pose / gaze_proxy
Из матрицы позы Face Landmarker вычисляются yaw/pitch/roll. При system check выполняется **индивидуальная калибровка**: базовая поза студента и допустимые отклонения (учитывают положение камеры/монитора). HEAD_AWAY — отклонение за пределы калиброванного коридора ≥ `head_away_seconds`; `payload {yaw, pitch, roll, baseline}`. `gaze_proxy` — оценка направления взгляда по iris-landmarks относительно калибровки; сигнал слабый (w = 0.08 в Balanced, 0 в Low), по умолчанию выключен, не создаёт инцидент сам по себе без сочетаний.

### phone_object
Object detector на кадре с частотой 2–5 FPS; детекции объединяются в трек (IoU ≥ 0.3 между кадрами); событие создаётся только при устойчивом треке ≥ `confirmation_seconds` (телефон 2 с — не по одному кадру, §13, §29). `confidence` — средний score трека, `quality` — размер объекта/резкость, `payload {bbox, class, frames, fps}`. Разрешённые материалы (`exams.allowed_materials`) отображаются студенту и учитываются проктором; классы `book_paper` при разрешённой бумаге понижаются по политике. Наушники — низкая severity (могут быть слуховыми аппаратами; accommodations).

### voice_activity / multiple_speakers
AudioWorklet VAD (энергия + спектральная плоскостность, калибровка шума при system check). Речевые сегменты ≥ `voice_activity_seconds` → VOICE_ACTIVITY (`payload {rms, snr, duration}`); `multiple_speakers` — эвристика по вариации основного тона/спектра в перекрывающихся сегментах (опционально, по умолчанию выключен, слабый сигнал). Аудио на сервер не передаётся, кроме evidence-клипов при триггере.

### scene_quality
Каждые ~1 с считаются `lighting` (средняя яркость/контраст), `blur` (дисперсия Лапласиана), `fps` pipeline, `dropped_frames`. Результат — `quality_score` для всех событий этого интервала и `SensorStatus.quality`; при `quality < min_quality` ≥ 5 с — SCENE_QUALITY_LOW (technical). Низкое качество **снижает** confidence других событий (§15) и показывает студенту нейтральную подсказку (§27).

### browser_guard (§14)
| Событие | Источник | Правило |
|---|---|---|
| TAB_HIDDEN | `document.visibilitychange` → `hidden` | `started_at` = момент скрытия, `ended_at` = возврат; точность timestamps — критерий §29 |
| WINDOW_BLUR | `window.blur/focus` | короткие (< 1 с) фокус-переключения объединяются |
| FULLSCREEN_EXIT | `fullscreenchange` при `require_fullscreen` | студент получает предложение вернуться; событие фиксируется |
| SCREEN_SHARE_STOP | пользователь остановил захват (`track.onended` по действию) при `require_screen_share` | high; предложение возобновить |
| SCREEN_TRACK_ENDED | трек экрана завершился технически (смена дисплея, сбой) | technical |
| COPY_PASTE | `copy/paste/cut` в области экзамена при `block_copy_paste` | medium; в разрешённых режимах не фиксируется |
В обычном web-режиме невозможно гарантировать блокировку ОС (§14): события фиксируются, но не блокируются; строгий lockdown — Safe Exam Browser/desktop shell (`lockdown_level = seb`) в будущей версии.

### sensor_guard (§14, §23)
CAMERA_LOST / MIC_LOST — `MediaStreamTrack.ended`, `muted`, исчезновение устройства (`devicechange`); NETWORK_LOST — `navigator.onLine=false` или отсутствие ответа heartbeat/autosave > N с. Все три — technical: отражаются в `sensor.status` (`camera|mic|network: lost`), в `technical_score`, у проктора — как технический статус; потеря сети сама по себе не нарушение (§23). Таймер экзамена продолжает идти по серверному дедлайну.

## Технические требования (§13) и их выполнение

| Требование | Реализация |
|---|---|
| Inference в Web Worker / Worker Pool | воркеры per-модель, main thread только рендерит UI и autosave |
| WebGPU основной, WASM/CPU fallback | `backend_preference: [webgpu, wasm, cpu]`, отчёт `ai_backend/ai_fallback` в `sensor.status` (ADR-004) |
| Адаптивная частота 2–10 FPS | планировщик снижает FPS при росте latency inference / загрузке CPU; приоритет `face_presence`, `browser_guard` |
| Событие содержит detector, model_version, confidence, quality, start/end, severity | контракт `ClientProctoringEvent`, валидация `ClientEventIn` |
| Phone/object не по одному кадру | трек ≥ 2 с (`confirmation_seconds`) |
| Gaze/head pose — temporal threshold и калибровка | 4/6 с, калибровка при system check, сохранение baseline в `system_check` |
| При деградации устройства AI снижает FPS, autosave не останавливается | AI и autosave — независимые контуры; IndexedDB-очередь |

## Что видит студент (§7, §27)

Индикаторы camera / mic / screen share / network / fullscreen; нейтральные подсказки («Пожалуйста, вернитесь в полноэкранный режим», «Улучшите освещение»); никаких обвинительных формулировок и отображения risk score студенту.
