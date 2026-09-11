# Детекторы клиентского AI-прокторинга (ТЗ §13, §14; логика — OpenProctorAI, ADR-022)

AI работает в браузере студента (ADR-001) по логике проекта OpenProctorAI 1:1 ([ADR-022](../adr/ADR-022-openproctor-ai-logic.md)):
face-api.js + COCO-SSD (TF.js, WebGL → CPU), цикл проверки раз в секунду (`OpenProctorMonitor`), мгновенные нарушения
с дебаунсом и предупреждение студенту. Результат — событие `ClientProctoringEvent` (`detector, model_version, confidence,
quality_score, severity, started_at/ended_at, payload`) по каталогу [event-catalog.md](event-catalog.md), где
`payload.op_type` — исходный тип OpenProctorAI. Риск и вердикт — [risk-engine.md](risk-engine.md); решение — человек (ADR-003).

## Сводная таблица

| Детектор (`detector`) | Как проверяется | Событие | Модель | Настройка (`policy.sensitivity`) | Дебаунс повтора |
|---|---|---|---|---|---|
| `phone_object` | COCO-SSD раз в 2 с, 4 прохода (весь кадр, центр 62 %, верхние углы 55 %); правило «наблюдение / срабатывание» по классу, окно 6.5 с | PHONE_DETECTED (`cell phone`, `remote`, `mouse`, `keyboard`, `tv`), BOOK_PAPER_DETECTED (`book`) | coco_ssd | `phone_detection_sensitivity` 60, `object_confidence` 0.25 | 14 → 5 с |
| `multiple_faces` | `detectAllFaces` (TinyFaceDetector 224) на снимке, > 1 лица | MULTIPLE_FACES | face_api | `multiple_person_sensitivity` 65 (порог 0.45 → 0.20) | 7 → 2 с |
| `face_presence` | лицо не найдено на снимке (после grace 5 с; не в окне «приоритета телефона») | FACE_MISSING | face_api | — | 10 с |
| `identity_drift` | дескриптор лица на каждом снимке против эталона, расстояние ≥ 0.6 | IDENTITY_MISMATCH | face_api | — | 10 с |
| `gaze_proxy` | смещение носа (`headOffset`) и центра глаз (`eyeOffset`) относительно центра челюсти | GAZE_AWAY | face_api | `head_movement_sensitivity` 55 (0.24 → 0.10), `gaze_sensitivity` 55 (0.18 → 0.07) | 14 → 4 с |
| `voice_activity` | RMS микрофона раз в 500 мс выше порога | VOICE_ACTIVITY | audio_rms | `audio_sensitivity` 55 (RMS 0.045 → 0.018), `detect_noise` | 10 → 3 с |
| `browser_guard` (§14) | вкладка / потеря фокуса (засчитывается вне дебаунса), fullscreen, screen share, copy/paste | TAB_HIDDEN, WINDOW_BLUR, FULLSCREEN_EXIT, SCREEN_SHARE_STOP, SCREEN_TRACK_ENDED, COPY_PASTE | — | `tab_switch_sensitivity` 70 | 4 → 0.6 с (вкладка) |
| `sensor_guard` (§14) | камера, микрофон, сеть | CAMERA_LOST, MIC_LOST, NETWORK_LOST (технические) | — | — | — |
| `manual` | ручной incident проктора (§9) | PROCTOR_MANUAL | — | — | — |

Стрелка «A → B» — значение при слайдере 0 и 100 (формулы `deriveRuntimeSensitivityThresholds`). `head_pose`,
`multiple_speakers`, `scene_quality` принимаются в политиках для совместимости, но логикой OpenProctorAI не используются.
Набор детекторов задаётся политикой и может переопределяться экзаменом и accommodations (§27): выключенный детектор
выключает свою ветку проверки, а сервер не учитывает его события в риске и вердикте.

## Цикл проверки (раз в секунду)

1. Раз в 2 с — предметы. Сработало правило → нарушение, предупреждение 5.5 с, «приоритет телефона» 8 с, конец цикла.
2. Снимок камеры (ширина ≤ 960, JPEG 0.9) → сверка лица → несколько лиц (предупреждение 3.5 с).
3. Лицо не подтверждено: первые 5 с — grace; телефон виден ≤ 8 с назад → нарушение «телефон»; действует приоритет
   телефона → пропуск; иначе FACE_MISSING / IDENTITY_MISMATCH (предупреждение 3 с).
4. Взгляд в сторону → GAZE_AWAY (предупреждение 2.5 с).
5. Всё чисто и удержание истекло → предупреждение снимается.

Проверки не накладываются: следующая начинается только после окончания предыдущей. Мониторинг включается на экране
экзамена (`setMonitoring`) — на шагах system check и идентификации события не отправляются.

## Evidence

Каждое нарушение запускает клип камеры 15 с до + 5 с после (без звука и экрана), см. ADR-022 и ADR-017.

## Идентификация перед экзаменом (§12)

Порядок OpenProctorAI: blink-liveness (моргание — EAR < 0.28 → открытие, или смещение лица > 6 px за 4.5 с), затем
сверка с эталонным фото (дескриптор 160/0.5 против снимка 160/0.4, расстояние < 0.6). `confidence = 1 − расстояние`,
порог политики по умолчанию 0.4. Кадр без лица — `retry`, не попытка.

## Что видит студент (§7, §27)

Плашка у превью камеры, как в OpenProctorAI: зелёная «AI-мониторинг» либо красная с предупреждением
(«Обнаружен телефон (запрещённый предмет)», «Отведение взгляда в сторону», «🔊 Обнаружен посторонний шум или голос» …)
и подсказки детектора предметов. Индикаторы camera / mic / screen share / network / fullscreen. Risk score и
AI-вердикт студенту не показываются.
