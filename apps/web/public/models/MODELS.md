# Клиентские AI-модели

Файлы отдаются с origin приложения (`/models/*`), чтобы прокторинг работал on-premise без
внешних CDN. Версии и контрольные суммы продублированы в `src/proctoring/aiModels.ts`;
тест `aiModels.test.ts` сверяет их с файлами. Меняя модель, обновите оба места — версия
уходит в `model_version` каждого события и фиксируется в snapshot сессии.

| Файл | Назначение | Версия для событий | SHA-256 | Лицензия |
| --- | --- | --- | --- | --- |
| `blaze_face_short_range.tflite` | детекция лиц (MediaPipe Face Detector, short range, float16) | `mediapipe-blazeface-short-range-f16@b4578f35` | `b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f` | Apache-2.0 |
| `efficientdet_lite0.tflite` | детекция предметов COCO (используются классы `cell phone`, `book`) | `mediapipe-efficientdet-lite0-f16@4b591000` | `4b59100025bea1235a84c1038879a6cccc9f6c49f5e41144e91e74d99e780993` | Apache-2.0 |
| `face_landmarker.task` | наклон головы и движение глаз, только локальная подсказка | `mediapipe-face-landmarker-f16@64184e22` | `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff` | Apache-2.0 |

Источник: `https://storage.googleapis.com/mediapipe-models/...` (см. `aiModels.ts`). WASM-рантайм
`@mediapipe/tasks-vision@1.0.1` копируется в `/mediapipe/wasm/` при сборке (`vite.config.ts`).

Ограничения (model card): BlazeFace short-range рассчитан на лицо в пределах ~2 м от камеры;
EfficientDet-Lite0 не различает бумагу и тетради (класс `paper` в COCO отсутствует), поэтому
BOOK_PAPER_DETECTED опирается только на класс `book`. Оба детектора работают по кадрам, а
события создаются лишь после временного подтверждения (`faceTemporal.ts`, `objectTemporal.ts`);
низкое качество кадра снижает confidence и никогда не повышает риск сам по себе.
