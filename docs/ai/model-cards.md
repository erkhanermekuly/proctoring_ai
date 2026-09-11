# Model cards клиентских AI-моделей (ТЗ §13, §32, §37; `apps/api/app/bootstrap.py`)

Модели и логика — OpenProctorAI ([ADR-022](../adr/ADR-022-openproctor-ai-logic.md)). Файлы раздаются из инфраструктуры
заказчика (`/models/<code>/<version>/`, `packages/client-ai/scripts/fetch-models.sh`); версии фиксируются на старте
сессии (`exam_sessions.model_versions`, ADR-014) и попадают в `model_version` каждого события.

Предыдущие модели (`face_landmarker` MediaPipe, `object_detector` YOLOv8n ONNX, `face_embedder` MobileFaceNet)
деактивированы: строки `ai_model_versions` сохранены для истории сессий, прошедших до ADR-022.

## 1. `face_api` — face-api (веса face-api.js 0.22.2)

| Поле | Значение |
|---|---|
| Версия | `face_api-0.22.2` |
| Сети | TinyFaceDetector, FaceLandmark68Net, FaceRecognitionNet (дескриптор 128) |
| Рантайм | @vladmandic/face-api 1.7.15 (API и веса face-api.js 0.22.2) на общем TF.js 4.22 с COCO-SSD, WebGL → CPU, основной поток |
| Лицензия | MIT |
| Замер на стенде | сверка e2e: тот же человек — уверенность 0.608 (расстояние 0.39), другой — 0.129 (0.87) |
| Размер | 6.8 МБ |
| Назначение | лицо на снимке, несколько лиц, отведение взгляда (68 точек), сверка с эталоном (евклидово расстояние < 0.6), blink-liveness (EAR < 0.28) |
| Параметры | снимок: TinyFaceDetector inputSize 160, score 0.4; эталон: 160 / 0.5; несколько лиц: 224 / порог слайдера 0.45 → 0.20 |
| Ограничения | чувствителен к освещению, ракурсу и очкам; дескриптор не калиброван (порог 0.6 — эмпирика OpenProctorAI); не используется для классификации пола, возраста, расы |

## 2. `coco_ssd` — COCO-SSD mobilenet_v2

| Поле | Значение |
|---|---|
| Версия | `coco_ssd-mobilenet_v2-2.2.2` |
| Рантайм | @tensorflow/tfjs 4 + @tensorflow-models/coco-ssd 2.2 в Web Worker (OffscreenCanvas), WebGL → CPU |
| Лицензия | Apache-2.0 |
| Размер | 65 МБ (model.json + 17 шардов) |
| Назначение | телефон и «смарт-устройства» (`cell phone`, `remote`, `mouse`, `keyboard`, `tv`), книга |
| Параметры | 4 прохода раз в 2 с, до 40 рамок, минимальный score `object_confidence` 0.25; пороги наблюдения/срабатывания по классу (`cell phone` 0.08/0.10 × множитель слайдера) |
| Ограничения | путает похожие предметы: пульт, мышь, клавиатура в кадре засчитываются как телефон (поведение OpenProctorAI); класса «наушники» нет; мелкие объекты ловятся за счёт кропов |

## 3. `audio_rms` — громкость микрофона

| Поле | Значение |
|---|---|
| Версия | `audio_rms-1.0` (без файла) |
| Метод | AnalyserNode fftSize 512, smoothing 0.3; раз в 500 мс RMS байтового сигнала |
| Порог | `audio_sensitivity` 55 → RMS 0.045 … 0.018 |
| Ограничения | не отличает речь от шума (любой громкий звук — VOICE_ACTIVITY) |

## Обновление версий

1. Новая версия → строка `ai_model_versions` (`version`, `artifact_url`, `sha256`, `metrics` по протоколу §37, `notes`);
   `is_active` снимается со старой версии.
2. Действующие сессии продолжают работать со своими `model_versions` (ADR-014).
3. Изменение порогов — через `policy.sensitivity` (новая версия политики), не через артефакт.
4. Model card обновляется в этом файле и в `ai_models.limitations`.
