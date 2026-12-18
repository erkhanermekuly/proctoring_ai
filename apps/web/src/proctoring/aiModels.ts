/**
 * Реестр клиентских AI-моделей (ADR-001). Файлы лежат в `public/models` и отдаются с того же
 * origin, что и приложение: on-premise развёртывание не зависит от внешних CDN. Версия модели
 * = имя + короткий SHA-256 файла; она уходит в поле `model_version` каждого события и
 * фиксируется в snapshot сессии на сервере.
 */
export interface ModelDescriptor {
  /** Идентификатор для `model_version` событий. */
  version: string;
  /** Путь относительно корня сайта. */
  path: string;
  /** SHA-256 файла: проверяется тестом `aiModels.test.ts` и может проверяться при загрузке. */
  sha256: string;
  license: string;
  source: string;
}

export const WASM_BASE_PATH = "/mediapipe/wasm";

export const FACE_MODEL: ModelDescriptor = {
  version: "mediapipe-blazeface-short-range-f16@b4578f35",
  path: "/models/blaze_face_short_range.tflite",
  sha256: "b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f",
  license: "Apache-2.0",
  source:
    "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/latest/blaze_face_short_range.tflite",
};

export const LANDMARK_MODEL: ModelDescriptor = {
  version: "mediapipe-face-landmarker-f16@64184e22",
  path: "/models/face_landmarker.task",
  sha256: "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff",
  license: "Apache-2.0",
  source: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
};

export const OBJECT_MODEL: ModelDescriptor = {
  version: "mediapipe-efficientdet-lite0-f16@4b591000",
  path: "/models/efficientdet_lite0.tflite",
  sha256: "4b59100025bea1235a84c1038879a6cccc9f6c49f5e41144e91e74d99e780993",
  license: "Apache-2.0",
  source:
    "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/latest/efficientdet_lite0.tflite",
};

/** Версия резервного детектора (Shape Detection API браузера, без score). */
export const SHAPE_DETECTION_VERSION = "shape-detection-face-v1";

/** Метки COCO, которые EfficientDet отдаёт для интересующих нас предметов. */
export const OBJECT_LABELS: Record<string, "phone" | "book"> = {
  "cell phone": "phone",
  book: "book",
};

export const MODELS: readonly ModelDescriptor[] = [FACE_MODEL, OBJECT_MODEL, LANDMARK_MODEL];
