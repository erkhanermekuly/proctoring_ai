/**
 * Декодирование выхода YOLOv8/YOLO11 (ONNX): [1, 4+nc, N] (cx, cy, w, h, scores…) или [1, N, 4+nc].
 * Классы — COCO; для прокторинга используется подмножество (`PROCTORING_CLASSES`).
 */
import { unletterboxBox, type Box, type Letterbox } from './letterbox';
import { nms, type Detection } from './nms';

export const COCO_CLASSES: readonly string[] = [
  'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
  'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow',
  'elephant', 'bear', 'zebra', 'giraffe', 'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee',
  'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard', 'tennis racket', 'bottle',
  'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple', 'sandwich', 'orange',
  'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch', 'potted plant', 'bed',
  'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard', 'cell phone', 'microwave', 'oven',
  'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase', 'scissors', 'teddy bear', 'hair drier', 'toothbrush',
];

/** Классы, интересные прокторингу (headphones нет в COCO — нужна дообученная модель, см. models/README.md). */
export const PROCTORING_CLASSES: readonly string[] = ['person', 'cell phone', 'book', 'laptop', 'tv', 'headphones', 'remote', 'keyboard'];

export interface DecodeOptions {
  scoreThreshold?: number;
  iouThreshold?: number;
  classNames?: readonly string[];
  keepClasses?: ReadonlySet<string> | null;
  /** Letterbox для перевода в координаты исходного кадра; если нет — координаты модели. */
  letterbox?: Letterbox | null;
  maxDetections?: number;
}

export function decodeYoloOutput(data: ArrayLike<number>, dims: readonly number[], options: DecodeOptions = {}): Detection[] {
  const classNames = options.classNames ?? COCO_CLASSES;
  const scoreThreshold = options.scoreThreshold ?? 0.35;
  const keep = options.keepClasses === undefined ? new Set(PROCTORING_CLASSES) : options.keepClasses;
  if (dims.length !== 3) return [];
  const [, d1, d2] = dims;
  const nc = classNames.length;
  // Раскладка: [1, 4+nc, N] (транспонированная, стандарт YOLOv8) либо [1, N, 4+nc].
  const transposed = d1 === 4 + nc || (d1 < d2 && d2 !== 4 + nc);
  const numBoxes = transposed ? d2 : d1;
  const stride = transposed ? d2 : d1 === numBoxes ? d2 : d1;
  const attrs = transposed ? d1 : d2;
  const classes = attrs - 4;
  const raw: Detection[] = [];
  const at = (box: number, attr: number): number => (transposed ? data[attr * stride + box] : data[box * attrs + attr]);
  for (let i = 0; i < numBoxes; i++) {
    let best = -1;
    let bestScore = 0;
    for (let c = 0; c < classes; c++) {
      const s = at(i, 4 + c);
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    if (best < 0 || bestScore < scoreThreshold) continue;
    const name = classNames[best] ?? `class_${best}`;
    if (keep && !keep.has(name)) continue;
    const cx = at(i, 0);
    const cy = at(i, 1);
    const w = at(i, 2);
    const h = at(i, 3);
    let box: Box = [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
    if (options.letterbox) box = unletterboxBox(box, options.letterbox);
    raw.push({ classId: best, className: name, score: bestScore, box });
  }
  const kept = nms(raw, options.iouThreshold ?? 0.45, true);
  return kept.slice(0, options.maxDetections ?? 50);
}
