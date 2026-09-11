/**
 * Операции над кадром для OpenProctorMonitor на реальных моделях (face-api.js + COCO-SSD) — порт OpenProctorAI 1:1
 * (captureSnapshot, detectObjectsFromVideo, detectObjects, verifyFaceClient, detectMultipleFaces, detectGazeAway; ADR-022).
 */
import type { MonitorProbes } from './monitor';
import type { ObjectsWorkerClient } from './objects-client';
import type { ImageInput, OpenProctorModels } from './models';
import { mergePasses, OBJECT_MAX_BOXES, passCrops, type CocoDetection, type ScoredClass } from './objects';
import { euclideanDistance, FACE_MATCH_DISTANCE, measureGaze, newBlinkState, blinkStep } from './face';

export const SNAPSHOT_MAX_WIDTH = 960;
export const SNAPSHOT_JPEG_QUALITY = 0.9;
/** Параметры TinyFaceDetector OpenProctorAI. */
export const FACE_CHECK_OPTIONS = { inputSize: 160, scoreThreshold: 0.4 } as const;
export const REFERENCE_FACE_OPTIONS = { inputSize: 160, scoreThreshold: 0.5 } as const;
export const MULTI_FACE_INPUT_SIZE = 224;
/**
 * Сколько проверка цикла ждёт ответ воркера COCO-SSD. На устройстве с WebGL 4 прохода укладываются — поведение 1:1;
 * на медленном проверка лица не ждёт, а результат по предметам обрабатывается следующей проверкой, когда придёт.
 */
export const OBJECT_WAIT_BUDGET_MS = 1500;

const sleep = (ms: number): Promise<null> => new Promise((r) => setTimeout(() => r(null), ms));

/** Кадр в воркер COCO-SSD; null — ответа ещё нет (проверка предметов в этом цикле пропускается). */
export async function detectViaWorker(client: ObjectsWorkerClient, source: ImageBitmapSource, minScore: number, budgetMs: number): Promise<ScoredClass[] | null> {
  if (client.busy) return client.takeLatest();
  const late = client.takeLatest();
  if (late) return late; // пришёл после прошлой проверки — обрабатываем его
  const bitmap = await createImageBitmap(source);
  const request = client.detect(bitmap, minScore).catch(() => [] as ScoredClass[]);
  const result = await Promise.race([request, sleep(budgetMs)]);
  if (result !== null) client.takeLatest(); // получен вовремя — повторно не отдаём
  return result;
}

export interface BrowserProbesOptions {
  models: OpenProctorModels;
  video: () => HTMLVideoElement | null;
  /** Эталонный дескриптор (фото профиля / face_verify); без него — только проверка наличия лица. */
  reference: () => Float32Array | null;
  document?: Document | null;
  objectWaitBudgetMs?: number;
}

function loadImage(doc: Document, src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = doc.createElement('img');
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('Image load failed'));
    image.src = src;
  });
}

/** Снимок камеры: ширина ≤ 960, JPEG 0.9 (как captureSnapshot OpenProctorAI). */
export async function captureSnapshot(video: HTMLVideoElement | null, doc: Document): Promise<HTMLImageElement> {
  if (!video || video.readyState < 2) throw new Error('Camera не доступна');
  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 480;
  const scale = vw > SNAPSHOT_MAX_WIDTH ? SNAPSHOT_MAX_WIDTH / vw : 1;
  const canvas = doc.createElement('canvas');
  canvas.width = Math.round(vw * scale);
  canvas.height = Math.round(vh * scale);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas не доступен');
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
  return loadImage(doc, canvas.toDataURL('image/jpeg', SNAPSHOT_JPEG_QUALITY));
}

/** 4 прохода COCO-SSD: весь кадр, центр 62 %, верх-право и верх-лево 55 % (растянуты до размера источника). */
export async function detectObjectsMultiPass(models: OpenProctorModels, source: ImageInput, w: number, h: number, minScore: number, doc: Document, fromVideo: boolean): Promise<ScoredClass[]> {
  const full = await models.detectObjects(source, OBJECT_MAX_BOXES, minScore);
  let base: CanvasImageSource = source;
  if (fromVideo) {
    const frame = doc.createElement('canvas');
    frame.width = w;
    frame.height = h;
    const fctx = frame.getContext('2d');
    if (!fctx) return mergePasses([full], minScore);
    fctx.drawImage(source, 0, 0, w, h);
    base = frame;
  }
  const region = (crop: [number, number, number, number]): HTMLCanvasElement => {
    const c = doc.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d')?.drawImage(base, crop[0], crop[1], crop[2], crop[3], 0, 0, w, h);
    return c;
  };
  const crops = passCrops(w, h);
  const center = await models.detectObjects(region(crops.center), OBJECT_MAX_BOXES, minScore);
  const [ur, ul] = await Promise.all([models.detectObjects(region(crops.upperRight), OBJECT_MAX_BOXES, minScore), models.detectObjects(region(crops.upperLeft), OBJECT_MAX_BOXES, minScore)]);
  return mergePasses([full, center, ur, ul] as CocoDetection[][], minScore);
}

export function createBrowserProbes(opts: BrowserProbesOptions): MonitorProbes<HTMLImageElement> {
  const doc = opts.document ?? (typeof document !== 'undefined' ? document : null);
  const m = opts.models;
  const needDoc = (): Document => {
    if (!doc) throw new Error('document недоступен');
    return doc;
  };
  return {
    async objectsFromVideo(minScore) {
      const video = opts.video();
      if (!m.objectsReady || !video || video.readyState < 2) return [];
      if (m.objectsWorker) return detectViaWorker(m.objectsWorker, video, minScore, opts.objectWaitBudgetMs ?? OBJECT_WAIT_BUDGET_MS).catch(() => []);
      try {
        return await detectObjectsMultiPass(m, video, video.videoWidth || 640, video.videoHeight || 480, minScore, needDoc(), true);
      } catch {
        return [];
      }
    },
    async objectsFromSnapshot(img, minScore) {
      if (!m.objectsReady) return [];
      if (m.objectsWorker) return detectViaWorker(m.objectsWorker, img, minScore, opts.objectWaitBudgetMs ?? OBJECT_WAIT_BUDGET_MS).catch(() => []);
      try {
        return await detectObjectsMultiPass(m, img, img.naturalWidth || img.width || 640, img.naturalHeight || img.height || 480, minScore, needDoc(), false);
      } catch {
        return [];
      }
    },
    snapshot: () => captureSnapshot(opts.video(), needDoc()),
    async verifyFace(img) {
      if (!m.faceReady) return { verified: false, code: 'verification_failed' };
      const reference = opts.reference();
      try {
        if (!reference) {
          // Допущение ADR-022: без эталона (нет фото профиля) проверяется только наличие лица.
          const face = await m.detectSingleFace(img, FACE_CHECK_OPTIONS);
          return face ? { verified: true, code: 'ok' } : { verified: false, code: 'no_face' };
        }
        const face = await m.detectSingleFace(img, { ...FACE_CHECK_OPTIONS, landmarks: true, descriptor: true });
        if (!face?.descriptor) return { verified: false, code: 'no_face' };
        const distance = euclideanDistance(reference, face.descriptor);
        return distance < FACE_MATCH_DISTANCE ? { verified: true, code: 'ok', distance } : { verified: false, code: 'face_mismatch', distance };
      } catch {
        return { verified: false, code: 'verification_failed' };
      }
    },
    async multipleFaces(img, scoreThreshold) {
      if (!m.faceReady) return false;
      try {
        return (await m.countFaces(img, { inputSize: MULTI_FACE_INPUT_SIZE, scoreThreshold })) > 1;
      } catch {
        return false;
      }
    },
    async gazeAway(img, headT, eyeT) {
      if (!m.faceReady) return { away: false, code: 'gaze_away' };
      try {
        const face = await m.detectSingleFace(img, { ...FACE_CHECK_OPTIONS, landmarks: true });
        if (!face?.landmarks) return { away: true, code: 'no_face' };
        const g = measureGaze(face.landmarks, headT, eyeT);
        if (!g) return { away: true, code: 'no_face' };
        return { away: g.away, code: 'gaze_away', headOffset: g.headOffset, eyeOffset: g.eyeOffset };
      } catch {
        return { away: false, code: 'gaze_away' };
      }
    },
  };
}

/** Дескриптор лица на эталонном изображении (фото профиля): TinyFaceDetector 160 / 0.5 + landmarks + descriptor. */
export async function referenceDescriptor(models: OpenProctorModels, image: Blob | ImageInput, doc: Document | null = typeof document !== 'undefined' ? document : null): Promise<Float32Array | null> {
  if (!models.faceReady) return null;
  let input: ImageInput;
  let url: string | null = null;
  if (image instanceof Blob) {
    if (!doc) return null;
    url = URL.createObjectURL(image);
    input = await loadImage(doc, url);
  } else input = image;
  try {
    const face = await models.detectSingleFace(input, { ...REFERENCE_FACE_OPTIONS, landmarks: true, descriptor: true });
    return face?.descriptor ?? null;
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}

/** Blink-liveness OpenProctorAI: 4.5 с, шаг 120 мс; моргание или смещение лица → пройдено. */
export async function verifyLivenessBlink(models: OpenProctorModels, video: HTMLVideoElement, durationMs = 4500, sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)), now: () => number = () => Date.now()): Promise<{ passed: boolean; blinked: boolean; moved: boolean }> {
  if (!models.faceReady) return { passed: false, blinked: false, moved: false };
  const start = now();
  let state = newBlinkState();
  while (now() - start < durationMs) {
    const face = await models.detectSingleFace(video, { ...FACE_CHECK_OPTIONS, landmarks: true }).catch(() => null);
    state = blinkStep(state, face);
    if (state.blinked) break;
    await sleep(120);
  }
  return { passed: state.blinked || state.moved, blinked: state.blinked, moved: state.moved };
}
