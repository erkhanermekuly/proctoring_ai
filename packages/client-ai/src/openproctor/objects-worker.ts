/// <reference lib="webworker" />
/**
 * COCO-SSD в Web Worker (ADR-022, ТЗ §13): те же 4 прохода OpenProctorAI (весь кадр, центр 62 %, верхние углы 55 %),
 * dedup IoU 0.4 и фильтр minScore, но вне основного потока — на устройстве без WebGL (TF.js на CPU) проход занимает
 * десятки секунд и в основном потоке замораживал бы экзамен (ввод, автосохранение).
 * Протокол: init {modelUrl} → ready {backend} | error; detect {id, bitmap, minScore} → result {id, detections} | error.
 */
import { mergePasses, OBJECT_MAX_BOXES, passCrops, type CocoDetection } from './objects';

type Detector = { detect(input: ImageData, maxBoxes?: number, minScore?: number): Promise<Array<{ class: string; score: number; bbox: number[] }>> };

const scope = self as unknown as DedicatedWorkerGlobalScope;
let model: Detector | null = null;

async function init(modelUrl: string): Promise<'webgl' | 'cpu'> {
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
  const cocoSsd = await import('@tensorflow-models/coco-ssd');
  model = (await cocoSsd.load({ base: 'mobilenet_v2', modelUrl })) as unknown as Detector;
  return tf.getBackend() === 'webgl' ? 'webgl' : 'cpu';
}

function toCoco(raw: Array<{ class: string; score: number; bbox: number[] }>): CocoDetection[] {
  return raw.map((d) => ({ class: d.class, score: d.score, bbox: [d.bbox[0] ?? 0, d.bbox[1] ?? 0, d.bbox[2] ?? 0, d.bbox[3] ?? 0] }));
}

async function detect(bitmap: ImageBitmap, minScore: number): Promise<ReturnType<typeof mergePasses>> {
  if (!model) throw new Error('model not loaded');
  const w = bitmap.width;
  const h = bitmap.height;
  const frame = new OffscreenCanvas(w, h);
  const fctx = frame.getContext('2d');
  if (!fctx) throw new Error('OffscreenCanvas 2d недоступен');
  fctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  const full = toCoco(await model.detect(fctx.getImageData(0, 0, w, h), OBJECT_MAX_BOXES, minScore));
  const region = (crop: [number, number, number, number]): ImageData => {
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d')!;
    ctx.drawImage(frame, crop[0], crop[1], crop[2], crop[3], 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  };
  const crops = passCrops(w, h);
  const center = toCoco(await model.detect(region(crops.center), OBJECT_MAX_BOXES, minScore));
  const [ur, ul] = await Promise.all([model.detect(region(crops.upperRight), OBJECT_MAX_BOXES, minScore), model.detect(region(crops.upperLeft), OBJECT_MAX_BOXES, minScore)]);
  return mergePasses([full, center, toCoco(ur), toCoco(ul)], minScore);
}

scope.onmessage = async (ev: MessageEvent) => {
  const m = ev.data as { type: 'init'; modelUrl: string } | { type: 'detect'; id: number; bitmap: ImageBitmap; minScore: number };
  try {
    if (m.type === 'init') scope.postMessage({ type: 'ready', backend: await init(m.modelUrl) });
    else if (m.type === 'detect') scope.postMessage({ type: 'result', id: m.id, detections: await detect(m.bitmap, m.minScore) });
  } catch (e) {
    scope.postMessage({ type: 'error', id: m.type === 'detect' ? m.id : null, message: e instanceof Error ? e.message : String(e) });
  }
};
