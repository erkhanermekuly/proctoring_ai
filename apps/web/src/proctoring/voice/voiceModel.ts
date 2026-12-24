/**
 * Модель речи для события «посторонний голос»: Silero VAD (только 16 кГц). Она отвечает на один
 * вопрос — звучит ли сейчас человеческая речь — и не распознаёт ни слов, ни того, кто говорит.
 * Выполняется в Web Worker браузера через onnxruntime-web; файл отдаётся с origin приложения,
 * при загрузке сверяется SHA-256. Звук устройство не покидает и нигде не сохраняется.
 */
export const VOICE_MODEL = {
  version: "silero-vad-v6.3-16k@59892301",
  path: "/models/voice/silero_vad_16k_op15.onnx",
  sha256: "59892301a48e373121ff29ef512598b4e5ff7ebba1a461e05d490fb3c21b354b",
  license: "MIT",
  source: "https://github.com/snakers4/silero-vad/blob/v6.3/src/silero_vad/data/silero_vad_16k_op15.onnx",
} as const;

/** `model_version` события: модель речи и правило сопоставления с движением губ. */
export const OUTSIDER_VOICE_VERSION = `${VOICE_MODEL.version}+lips-v1`;

export const VOICE_SAMPLE_RATE = 16_000;
/** Модель принимает ровно 512 отсчётов (32 мс) и 64 последних отсчёта предыдущего кадра. */
export const VOICE_FRAME = 512;
export const VOICE_CONTEXT = 64;
export const VOICE_FRAME_MS = (VOICE_FRAME / VOICE_SAMPLE_RATE) * 1_000;
/** Кадров в одной посылке захвата: 128 мс звука, около 8 сообщений в секунду. */
export const VOICE_BATCH_FRAMES = 4;
