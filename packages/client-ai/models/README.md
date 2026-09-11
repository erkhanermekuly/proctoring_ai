# Модели Client AI

Каталог раздаётся приложением как `modelsBaseUrl` (в apps/web — `VITE_MODELS_BASE_URL`, по умолчанию `/models`).
Файлы моделей **не коммитятся** (`.gitignore`), их раскладывает `scripts/fetch-models.sh` или CI.

## Структура

```
models/
├── face_landmarker/face_landmarker-v1.0/face_landmarker.task   # MediaPipe (официальный CDN Google)
│                                       /manifest.json
├── object_detector/object_detector-1.0/model.onnx              # YOLO-подобная ONNX-модель
│                                       /manifest.json           # { "input_size": 640, "classes": [...], "score_threshold": 0.35 }
├── face_embedder/face_embedder-1.0/model.onnx                  # ArcFace/MobileFaceNet-подобный эмбеддер
│                                   /manifest.json               # { "input_size": 112, "mean": 127.5, "std": 128 }
├── mediapipe/wasm/                                             # @mediapipe/tasks-vision/wasm/*
└── onnxruntime/                                                # onnxruntime-web/dist/*.wasm (+ .mjs)
```

Путь строится как `${modelsBaseUrl}/<ai_models.code>/<ai_models.version>/…`. Значения `code`/`version`
совпадают с таблицей `ai_models` (ТЗ §20) и с `session.requirements.model_versions` — версия модели
фиксируется на старте сессии (ТЗ §22, ADR-007) и попадает в `model_version` каждого события.

| code | version (по умолчанию) | Рантайм | Файл |
| --- | --- | --- | --- |
| `face_landmarker` | `face_landmarker-v1.0` | `@mediapipe/tasks-vision` (GPU delegate при WebGPU, иначе CPU/WASM) | `face_landmarker.task` |
| `object_detector` | `object_detector-1.0` | `onnxruntime-web` (webgpu EP → wasm) | `model.onnx` |
| `face_embedder` | `face_embedder-1.0` | `onnxruntime-web` (webgpu EP → wasm) | `model.onnx` |

Встроенные DSP-детекторы без файлов: `vad_dsp-1.0` (VOICE_ACTIVITY / MULTIPLE_SPEAKERS), `scene_quality-1.0`.

## Как получить модели

```bash
cd packages/client-ai
./scripts/fetch-models.sh                 # → ./models
./scripts/fetch-models.sh ../../apps/web/public/models
```

1. **Face Landmarker** — скачивается автоматически:
   `https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task` (Apache-2.0).
   Wasm-рантайм копируется из `node_modules/@mediapipe/tasks-vision/wasm`.
2. **Object detector** — экспортируйте YOLOv8n/YOLO11n (Ultralytics, AGPL-3.0 — проверьте лицензию для вашей организации)
   или другую модель с выходом `[1, 4+nc, N]` / `[1, N, 4+nc]`:
   ```bash
   pip install ultralytics
   yolo export model=yolov8n.pt format=onnx imgsz=640 opset=17 simplify=True
   cp yolov8n.onnx models/object_detector/object_detector-1.0/model.onnx
   ```
   `manifest.json` (опционально): `input_size`, `classes` (порядок классов модели), `score_threshold`, `file`.
   Классы COCO покрывают `cell phone`, `book`, `laptop`, `tv`, `remote`, `keyboard`; класса **headphones** в COCO нет —
   для HEADPHONES_DETECTED нужна дообученная модель с классом `headphones` (маппинг в `DEFAULT_CLASS_MAP`).
3. **Face embedder** — любая ONNX-модель верификации лиц со входом `1×3×112×112` (например, InsightFace
   MobileFaceNet / ArcFace-r50, лицензия MIT для моделей buffalo_sc; проверьте условия использования):
   `manifest.json`: `{ "input_size": 112, "mean": 127.5, "std": 128 }`. Выход L2-нормализуется в пакете, сравнение — cosine
   против `identity_threshold` (ТЗ §12: порог настраивается).

Если модель отсутствует или не загрузилась, соответствующая задача переходит в состояние `unavailable`,
движок продолжает работу без неё (`backend.tasks`, `getStatus().detectors[*] === 'unavailable'`), в `SensorStatus`
выставляется `ai_fallback = true`.

## Требования к раздаче

- Заголовки `Cross-Origin-Opener-Policy: same-origin` и `Cross-Origin-Embedder-Policy: credentialless|require-corp`
  включают многопоточный WASM (SharedArrayBuffer); без них используется однопоточный WASM.
- `.wasm` должен отдаваться с `Content-Type: application/wasm`; включите кэширование (`Cache-Control: max-age=...`).
- Для on-premise развёртывания (ТЗ §22) все файлы раздаются из инфраструктуры заказчика; внешние CDN не нужны.

## Model cards

Краткие карточки (ТЗ §32: model cards/versions/metrics/limitations) хранятся в `ai_models` (`limitations`) и в `docs/`.
Ограничения: Face Landmarker чувствителен к освещению/маскам; object detector даёт ложные срабатывания на
похожие предметы (поэтому обязательна temporal confirmation); face embedder не предназначен для
классификации по расе/возрасту и используется только для сравнения с эталоном.

## Состояние на стенде разработки

| Модель | Есть | Что даёт |
| --- | --- | --- |
| `face_landmarker` | да | лицо в кадре, второе лицо, поза головы, взгляд, качество сцены |
| `object_detector` | да (YOLOv8n, 320×320, COCO) | телефон, книга, ноутбук, второй человек |
| `vad_dsp` (без файла) | да | голос и посторонний шум |
| `face_embedder` | да (MobileFaceNet, Apache-2.0) | сверка с эталонным фото и identity drift (ТЗ §12) |

`face_embedder` скачивается и готовится `fetch-models.sh` через `scripts/prepare-face-embedder.py`
(нужен `uv`). Если файла нет, движок один раз пишет `[client-ai] embedder: … (fatal)` и работает
без сверки — идентификация идёт через liveness.

## Сверка лица: выравнивание и калибровка (ADR-020)

Перед эмбеддером лицо выравнивается по пяти точкам MediaPipe (радужки, нос, углы рта) в шаблон
ArcFace 112×112 (`src/vision/align.ts`). Косинус эмбеддингов переводится в вероятность «тот же
человек» Platt-калибровкой из `manifest.json` — порог политики задан на этой шкале.

Калибровка воспроизводится `scripts/calibrate-face-embedder.py` (LFW: подгонка на train, проверка на test):

| Подготовка лица | AUC | EER |
| --- | --- | --- |
| кроп по рамке (прежний способ) | 0.931 | 14.2% |
| выравнивание по 5 точкам | 0.998 | 1.1% |

| Порог политики | ⇔ косинус | FAR | TAR |
| --- | --- | --- | --- |
| 0.6 (по умолчанию) | ≥ 0.319 | 0.45% | 98.4% |
| 0.7 | ≥ 0.333 | 0% из 445 | 98.4% |

Новая версия эмбеддера обязана принести свою калибровку: коэффициенты зависят от модели и способа
подготовки лица. `manifest.json` браузер перепроверяет при каждой загрузке (`Cache-Control: no-cache`),
бинарники моделей неизменны и кэшируются на год.

## Как раздаётся

Gateway монтирует этот каталог read-only и отдаёт как `/models/` (`MODELS_SOURCE` в compose).
Блок `types` в `nginx/snippets/app-locations.conf` перечисляет **все** расширения каталога:
он заменяет карту MIME целиком, и без `text/javascript` для `.js`/`.mjs` рантаймы MediaPipe
и onnxruntime-web не исполняются браузером.

## Воркеры и основной поток

Задачи `objects` и `embedder` (onnxruntime-web) работают в module-воркере. Загрузчик MediaPipe —
классический скрипт с неявным глобалом, в module-воркере он падает с «ModuleFactory not set»,
поэтому `TaskClient` при отказе воркера повторяет инициализацию в основном потоке, где
`FilesetResolver` подключает загрузчик через `<script>`. На практике `vision` работает инлайном.
