/**
 * Модель локальной сверки личности (план, P0-05): SFace из OpenCV Zoo — те же веса, что у
 * серверного движка (`apps/api/models/face`), но выполняются в Web Worker браузера через
 * onnxruntime-web (WASM). Файл отдаётся с origin приложения; при загрузке сверяется SHA-256.
 *
 * `IDENTITY_MODEL_VERSION` — версия из закрытого справочника событий (`identity-1`): она уходит
 * в событие IDENTITY_MISMATCH и в запись о регистрации устройства. Смена весов, порога или
 * способа выравнивания — новая версия справочника и новая регистрация устройств.
 */
export const IDENTITY_MODEL_VERSION = "identity-1";

export const IDENTITY_MODEL = {
  version: "opencv-sface-2021dec@0ba9fbfa",
  path: "/models/identity/face_recognition_sface_2021dec.onnx",
  sha256: "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
  license: "Apache-2.0",
  source: "https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface",
} as const;

/** WASM-рантайм onnxruntime-web отдаётся с origin приложения (vite.config.ts, плагин onnxWasmAssets). */
export const ORT_WASM_PATH = "/ort/ort-wasm-simd-threaded.wasm";

export const CROP_SIZE = 112;
export const EMBEDDING_SIZE = 128;
/** Косинусное сходство SFace, рекомендованное авторами модели (то же, что FACE_MATCH_THRESHOLD). */
export const MATCH_THRESHOLD = 0.363;
