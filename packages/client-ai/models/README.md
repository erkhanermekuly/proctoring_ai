# Модели Client AI

Каталог раздаётся приложением как `modelsBaseUrl` (в apps/web — `VITE_MODELS_BASE_URL`, по умолчанию `/models`).
Файлы моделей **не коммитятся** (`.gitignore`), их раскладывает `scripts/fetch-models.sh` или CI.
Логика и модели — OpenProctorAI (ADR-022).

## Структура

```
models/
├── face_api/face_api-0.22.2/                       # веса face-api.js 0.22.2 (MIT), рантайм @vladmandic/face-api
│   ├── tiny_face_detector_model-weights_manifest.json + -shard1
│   ├── face_landmark_68_model-weights_manifest.json + -shard1
│   ├── face_recognition_model-weights_manifest.json + -shard1, -shard2
│   └── manifest.json
└── coco_ssd/coco_ssd-mobilenet_v2-2.2.2/           # @tensorflow-models/coco-ssd, base mobilenet_v2 (Apache-2.0)
    ├── model.json + group1-shard1of17 … group1-shard17of17
    └── manifest.json
```

Путь строится как `${modelsBaseUrl}/<ai_models.code>/<ai_models.version>/…`; `code`/`version` совпадают с таблицей
`ai_models` и с `session.requirements.model_versions` — версия фиксируется на старте сессии (ТЗ §22, ADR-007)
и попадает в `model_version` каждого события.

| code | version | Рантайм | Размер |
| --- | --- | --- | --- |
| `face_api` | `face_api-0.22.2` | @vladmandic/face-api 1.7.15 на TF.js 4.22 | 6.8 МБ |
| `coco_ssd` | `coco_ssd-mobilenet_v2-2.2.2` | @tensorflow/tfjs 4 + coco-ssd 2.2, WebGL → CPU | 65 МБ |

Встроенная «модель» без файлов: `audio_rms-1.0` (VOICE_ACTIVITY).

## Как получить модели

```bash
cd packages/client-ai
./scripts/fetch-models.sh                 # → ./models
./scripts/fetch-models.sh ../../apps/web/public/models
```

- face-api.js — из `FACE_API_WEIGHTS_DIR` (по умолчанию копия OpenProctorAI рядом с проектом:
  `../OpenProctorAI/frontend/public/models`), иначе из репозитория face-api.js на GitHub.
- COCO-SSD — `https://storage.googleapis.com/tfjs-models/savedmodel/ssd_mobilenet_v2/` (model.json + 17 шардов).

Если модель не загрузилась, соответствующая ветка монитора выключается (`getStatus().models`), движок
продолжает работу; в `SensorStatus` выставляется `ai_fallback = true`.

## Требования к раздаче

- Шарды весов **без расширения** — nginx отдаёт их как `application/octet-stream` (`default_type` в
  `infra/docker/nginx/snippets/app-locations.conf` и `apps/web/nginx.conf`).
- `manifest.json` / `model.json` перепроверяются браузером (`Cache-Control: no-cache`), шарды неизменны и кэшируются на год.
- Для on-premise развёртывания (ТЗ §2) все файлы раздаются из инфраструктуры заказчика; внешние CDN не нужны.

## Ограничения моделей

- TinyFaceDetector чувствителен к освещению и ракурсу; сверка дескрипторов (порог 0.6) — только сравнение с эталоном,
  не классификация по полу/возрасту/расе.
- COCO-SSD путает похожие предметы (пульт, мышь, клавиатура засчитываются как телефон — поведение OpenProctorAI);
  класса «наушники» в COCO нет.

## Как раздаётся

Gateway монтирует этот каталог read-only и отдаёт как `/models/` (`MODELS_SOURCE` в compose).
