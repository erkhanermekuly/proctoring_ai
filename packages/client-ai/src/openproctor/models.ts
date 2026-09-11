/**
 * Модели AI-прокторинга OpenProctorAI (ADR-022): face-api.js (TinyFaceDetector + 68 landmarks + FaceRecognitionNet)
 * и COCO-SSD mobilenet_v2 (TF.js, WebGL → CPU). Файлы моделей раздаются локально из `${modelsBaseUrl}/<code>/<version>/`
 * (on-premise, ТЗ §2) — в отличие от OpenProctorAI, COCO-SSD не тянется с CDN Google.
 */
import type * as FaceApiModule from 'face-api.js';
import type { CocoDetection } from './objects';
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
  /** Backend TF.js COCO-SSD: 'webgl' | 'cpu' | 'off'. */
  readonly backend: 'webgl' | 'cpu' | 'off';
  detectSingleFace(input: ImageInput, opts: FaceDetectOptions): Promise<FaceObservation | null>;
  countFaces(input: ImageInput, opts: { inputSize: number; scoreThreshold: number }): Promise<number>;
  detectObjects(input: ImageInput, maxBoxes: number, minScore: number): Promise<CocoDetection[]>;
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
  tfBackend: 'webgl' | 'cpu' | 'off' = 'off';
  /** Backend встроенного в face-api.js tfjs-core — если COCO-SSD не загружался. */
  faceBackend: 'webgl' | 'cpu' | 'off' = 'off';

  get faceReady(): boolean {
    return this.faceApi !== null;
  }

  get objectsReady(): boolean {
    return this.coco !== null;
  }

  get backend(): 'webgl' | 'cpu' | 'off' {
    return this.tfBackend !== 'off' ? this.tfBackend : this.faceBackend;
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

/** Загружает модели параллельно; недоступная модель не мешает остальным (faceReady/objectsReady = false). */
export async function loadOpenProctorModels(opts: LoadModelsOptions): Promise<OpenProctorModels> {
  const models = new BrowserModels();
  const tasks: Promise<void>[] = [];
  if (opts.face) {
    tasks.push(
      (async () => {
        const api = (await import('face-api.js')) as FaceApi;
        const url = modelDir(opts.modelsBaseUrl, 'face_api', opts.modelVersions.face_api ?? 'face_api-0.22.2');
        await Promise.all([api.nets.tinyFaceDetector.loadFromUri(url), api.nets.faceLandmark68Net.loadFromUri(url), api.nets.faceRecognitionNet.loadFromUri(url)]);
        models.faceApi = api;
        const b = (api as { tf?: { getBackend?: () => string } }).tf?.getBackend?.();
        models.faceBackend = b === 'webgl' ? 'webgl' : 'cpu';
      })().catch((e) => opts.onError?.('face_api', e)),
    );
  }
  if (opts.objects) {
    tasks.push(
      (async () => {
        await import('@tensorflow/tfjs-backend-webgl');
        await import('@tensorflow/tfjs-backend-cpu');
        const tf = await import('@tensorflow/tfjs');
        try {
          await tf.setBackend('webgl');
          await tf.ready();
          models.tfBackend = 'webgl';
        } catch {
          await tf.setBackend('cpu');
          await tf.ready();
          models.tfBackend = 'cpu';
        }
        if (tf.getBackend() !== 'webgl') models.tfBackend = 'cpu';
        const cocoSsd = await import('@tensorflow-models/coco-ssd');
        const url = `${modelDir(opts.modelsBaseUrl, 'coco_ssd', opts.modelVersions.coco_ssd ?? 'coco_ssd-mobilenet_v2-2.2.2')}/model.json`;
        models.coco = (await cocoSsd.load({ base: 'mobilenet_v2', modelUrl: url })) as unknown as CocoModel;
      })().catch((e) => {
        models.tfBackend = 'off';
        opts.onError?.('coco_ssd', e);
      }),
    );
  }
  await Promise.all(tasks);
  return models;
}
