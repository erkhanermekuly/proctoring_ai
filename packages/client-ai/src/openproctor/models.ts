/**
 * Модели AI-прокторинга OpenProctorAI (ADR-022): face-api (TinyFaceDetector + 68 landmarks + FaceRecognitionNet)
 * и COCO-SSD mobilenet_v2 (TF.js, WebGL → CPU). Файлы моделей раздаются локально из `${modelsBaseUrl}/<code>/<version>/`
 * (on-premise, ТЗ §2) — в отличие от OpenProctorAI, COCO-SSD не тянется с CDN Google.
 *
 * face-api — форк @vladmandic/face-api (тот же API, сети и файлы весов, что у face-api.js 0.22.2) на TF.js 4:
 * face-api.js 0.22.2 несёт свой tfjs-core 1.7, а оба tfjs-core занимают один глобальный слот движка `_tfengine`,
 * поэтому в одной вкладке с COCO-SSD (tfjs 4) одна из моделей неизбежно ломается («t.incRef is not a function»).
 * Здесь обе модели работают на одном движке TF.js 4.22.
 */
import type * as FaceApiModule from '@vladmandic/face-api';
import type * as TfModule from '@tensorflow/tfjs';
import type { CocoDetection } from './objects';
import { ObjectsWorkerClient } from './objects-client';
import type { FaceObservation } from './face';

export type ImageInput = HTMLVideoElement | HTMLImageElement | HTMLCanvasElement;

export interface FaceDetectOptions {
  inputSize: number;
  scoreThreshold: number;
  landmarks?: boolean;
  descriptor?: boolean;
}

/** Абстракция моделей для монитора, liveness и сверки лица. */
export interface OpenProctorModels {
  readonly faceReady: boolean;
  readonly objectsReady: boolean;
  /** Backend общего движка TF.js: 'webgl' | 'cpu' | 'off' (ни одна модель не загружена). */
  readonly backend: 'webgl' | 'cpu' | 'off';
  detectSingleFace(input: ImageInput, opts: FaceDetectOptions): Promise<FaceObservation | null>;
  countFaces(input: ImageInput, opts: { inputSize: number; scoreThreshold: number }): Promise<number>;
  detectObjects(input: ImageInput, maxBoxes: number, minScore: number): Promise<CocoDetection[]>;
  /** COCO-SSD в Web Worker (если удалось запустить) — 4 прохода вне основного потока. */
  readonly objectsWorker?: ObjectsWorkerClient | null;
}

export interface LoadModelsOptions {
  modelsBaseUrl: string;
  modelVersions: Readonly<Record<string, string>>;
  face: boolean;
  objects: boolean;
  onError?: (scope: 'face_api' | 'coco_ssd', error: unknown) => void;
}

type FaceApi = typeof FaceApiModule;
type CocoModel = { detect(input: ImageInput, maxBoxes?: number, minScore?: number): Promise<Array<{ class: string; score: number; bbox: number[] }>> };

export function modelDir(modelsBaseUrl: string, code: string, version: string): string {
  return `${modelsBaseUrl.replace(/\/+$/, '')}/${code}/${version}`;
}

class BrowserModels implements OpenProctorModels {
  faceApi: FaceApi | null = null;
  coco: CocoModel | null = null;
  objectsWorker: ObjectsWorkerClient | null = null;
  tfBackend: 'webgl' | 'cpu' | 'off' = 'off';

  get faceReady(): boolean {
    return this.faceApi !== null;
  }

  get objectsReady(): boolean {
    return this.coco !== null || this.objectsWorker !== null;
  }

  get backend(): 'webgl' | 'cpu' | 'off' {
    return this.faceReady || this.objectsReady ? this.tfBackend : 'off';
  }

  async detectSingleFace(input: ImageInput, opts: FaceDetectOptions): Promise<FaceObservation | null> {
    const api = this.faceApi;
    if (!api) return null;
    const options = new api.TinyFaceDetectorOptions({ inputSize: opts.inputSize, scoreThreshold: opts.scoreThreshold });
    if (!opts.landmarks && !opts.descriptor) {
      const d = await api.detectSingleFace(input, options);
      return d ? { box: boxOf(d.box), score: d.score, landmarks: null, descriptor: null } : null;
    }
    const withLandmarks = api.detectSingleFace(input, options).withFaceLandmarks();
    const r = opts.descriptor ? await withLandmarks.withFaceDescriptor() : await withLandmarks;
    if (!r) return null;
    const lm = r.landmarks;
    return {
      box: boxOf(r.detection.box),
      score: r.detection.score,
      landmarks: { jaw: lm.getJawOutline(), nose: lm.getNose(), leftEye: lm.getLeftEye(), rightEye: lm.getRightEye() },
      descriptor: 'descriptor' in r ? (r as { descriptor: Float32Array }).descriptor : null,
    };
  }

  async countFaces(input: ImageInput, opts: { inputSize: number; scoreThreshold: number }): Promise<number> {
    const api = this.faceApi;
    if (!api) return 0;
    const faces = await api.detectAllFaces(input, new api.TinyFaceDetectorOptions(opts));
    return faces.length;
  }

  async detectObjects(input: ImageInput, maxBoxes: number, minScore: number): Promise<CocoDetection[]> {
    if (!this.coco) return [];
    const raw = await this.coco.detect(input, maxBoxes, minScore);
    return raw.map((d) => ({ class: d.class, score: d.score, bbox: [d.bbox[0] ?? 0, d.bbox[1] ?? 0, d.bbox[2] ?? 0, d.bbox[3] ?? 0] }));
  }
}

function boxOf(b: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number } {
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}

type Tf = typeof TfModule;

/** Один движок TF.js на обе модели: WebGL, при недоступности — CPU. */
async function initTf(): Promise<{ tf: Tf; backend: 'webgl' | 'cpu' }> {
  await import('@tensorflow/tfjs-backend-webgl');
  await import('@tensorflow/tfjs-backend-cpu');
  const tf = await import('@tensorflow/tfjs');
  try {
    if (!(await tf.setBackend('webgl'))) throw new Error('webgl unavailable');
    await tf.ready();
  } catch {
    await tf.setBackend('cpu');
    await tf.ready();
  }
  return { tf, backend: tf.getBackend() === 'webgl' ? 'webgl' : 'cpu' };
}

/** Загружает модели параллельно; недоступная модель не мешает остальным (faceReady/objectsReady = false). */
export async function loadOpenProctorModels(opts: LoadModelsOptions): Promise<OpenProctorModels> {
  const models = new BrowserModels();
  try {
    models.tfBackend = (await initTf()).backend;
  } catch (e) {
    if (opts.face) opts.onError?.('face_api', e);
    if (opts.objects) opts.onError?.('coco_ssd', e);
    return models;
  }
  const tasks: Promise<void>[] = [];
  if (opts.face) {
    tasks.push(
      (async () => {
        const api = (await import('@vladmandic/face-api/dist/face-api.esm-nobundle.js')) as unknown as FaceApi;
        const url = modelDir(opts.modelsBaseUrl, 'face_api', opts.modelVersions.face_api ?? 'face_api-0.22.2');
        await Promise.all([api.nets.tinyFaceDetector.loadFromUri(url), api.nets.faceLandmark68Net.loadFromUri(url), api.nets.faceRecognitionNet.loadFromUri(url)]);
        models.faceApi = api;
      })().catch((e) => opts.onError?.('face_api', e)),
    );
  }
  if (opts.objects) {
    tasks.push(
      (async () => {
        const url = new URL(`${modelDir(opts.modelsBaseUrl, 'coco_ssd', opts.modelVersions.coco_ssd ?? 'coco_ssd-mobilenet_v2-2.2.2')}/model.json`, globalThis.location?.href).href;
        // сначала Web Worker (ТЗ §13): без WebGL проход COCO-SSD на CPU длится десятки секунд и заморозил бы экзамен
        if (typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function') {
          let client: ObjectsWorkerClient | null = null;
          try {
            client = new ObjectsWorkerClient(new Worker(new URL('./objects-worker.js', import.meta.url), { type: 'module' }));
            await client.init(url);
            models.objectsWorker = client;
            return;
          } catch (e) {
            client?.dispose();
            opts.onError?.('coco_ssd', new Error(`objects worker недоступен, COCO-SSD в основном потоке: ${e instanceof Error ? e.message : String(e)}`));
          }
        }
        const cocoSsd = await import('@tensorflow-models/coco-ssd');
        models.coco = (await cocoSsd.load({ base: 'mobilenet_v2', modelUrl: url })) as unknown as CocoModel;
      })().catch((e) => opts.onError?.('coco_ssd', e)),
    );
  }
  await Promise.all(tasks);
  return models;
}
