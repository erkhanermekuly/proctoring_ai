import { describe, expect, it } from 'vitest';
import { computeLetterbox, unletterboxBox, rgbaToChw, nms, iou, decodeYoloOutput, COCO_CLASSES } from '../src/objects';
import { ObjectDetectorTemporal } from '../src/detectors/objects-temporal';
import type { Detection } from '../src/objects/nms';
import { collector } from './helpers';

describe('letterbox / nms / decode', () => {
  it('computeLetterbox сохраняет пропорции и центрирует', () => {
    const lb = computeLetterbox(1280, 720, 640);
    expect(lb.scale).toBeCloseTo(0.5);
    expect(lb.newWidth).toBe(640);
    expect(lb.newHeight).toBe(360);
    expect(lb.padX).toBe(0);
    expect(lb.padY).toBe(140);
    const box = unletterboxBox([0, 140, 640, 500], lb);
    expect(box).toEqual([0, 0, 1280, 720]);
  });

  it('rgbaToChw нормализует в 0..1 и раскладывает по каналам', () => {
    const rgba = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
    const chw = rgbaToChw(rgba, 2);
    expect(Array.from(chw)).toEqual([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]);
  });

  it('nms подавляет пересекающиеся боксы одного класса', () => {
    const dets: Detection[] = [
      { classId: 0, className: 'a', score: 0.9, box: [0, 0, 10, 10] },
      { classId: 0, className: 'a', score: 0.8, box: [1, 1, 11, 11] },
      { classId: 1, className: 'b', score: 0.7, box: [0, 0, 10, 10] },
      { classId: 0, className: 'a', score: 0.6, box: [50, 50, 60, 60] },
    ];
    expect(iou([0, 0, 10, 10], [0, 0, 10, 10])).toBe(1);
    const kept = nms(dets, 0.45);
    expect(kept.map((d) => d.score)).toEqual([0.9, 0.7, 0.6]);
  });

  it('decodeYoloOutput разбирает [1, 4+nc, N] и переводит в координаты кадра', () => {
    const nc = COCO_CLASSES.length;
    const N = 2;
    const data = new Float32Array((4 + nc) * N);
    const at = (attr: number, box: number, v: number): void => {
      data[attr * N + box] = v;
    };
    // box 0: cell phone (67) в центре модели
    at(0, 0, 320);
    at(1, 0, 320);
    at(2, 0, 100);
    at(3, 0, 60);
    at(4 + 67, 0, 0.9);
    // box 1: bottle (39) — не в PROCTORING_CLASSES
    at(0, 1, 100);
    at(1, 1, 100);
    at(2, 1, 20);
    at(3, 1, 20);
    at(4 + 39, 1, 0.95);
    const lb = computeLetterbox(1280, 720, 640);
    const dets = decodeYoloOutput(data, [1, 4 + nc, N], { letterbox: lb });
    expect(dets).toHaveLength(1);
    expect(dets[0].className).toBe('cell phone');
    expect(dets[0].box[0]).toBeCloseTo(540);
    expect(dets[0].box[1]).toBeCloseTo(300);
  });
});

describe('ObjectDetectorTemporal (temporal confirmation, ТЗ §13)', () => {
  const phone = (score: number): Detection => ({ classId: 67, className: 'cell phone', score, box: [100, 100, 200, 200] });

  it('по одному кадру событие не эмитится', () => {
    const c = collector();
    const det = new ObjectDetectorTemporal({ confirmSeconds: 2, confirmFrames: 3, emit: c.emit });
    det.update([phone(0.95)], 1, 1000);
    det.update([], 1, 1500);
    det.update([], 1, 2000);
    det.update([], 1, 4000);
    det.tick(6000);
    expect(c.list).toHaveLength(0);
  });

  it('K кадров подряд подтверждают телефон с усреднённым confidence', () => {
    const c = collector();
    const det = new ObjectDetectorTemporal({ confirmSeconds: 2, confirmFrames: 3, emit: c.emit });
    det.update([phone(0.6)], 1, 1000);
    det.update([phone(0.8)], 1, 1200);
    det.update([phone(1.0)], 1, 1400);
    const open = c.list.find((e) => e.phase === 'open');
    expect(open?.eventType).toBe('PHONE_DETECTED');
    // confidence эпизода — среднее по скользящему окну (0.6, 0.7, 0.8 → 0.7), а не максимум одного кадра
    expect(open?.confidence).toBeCloseTo(0.7, 5);
    det.update([], 1, 1600);
    det.update([], 1, 1800);
    det.update([], 1, 2000);
    det.tick(4000);
    const close = c.list.find((e) => e.phase === 'close');
    expect(close).toBeDefined();
    expect(close?.endedAtMs).toBe(1400);
    expect(close?.payload.class).toBe('cell phone');
  });

  it('длительное присутствие подтверждает даже при редких кадрах', () => {
    const c = collector();
    const det = new ObjectDetectorTemporal({ confirmSeconds: 2, confirmFrames: 10, emit: c.emit, releaseMs: 5000 });
    det.update([phone(0.7)], 1, 0);
    det.update([phone(0.7)], 1, 2500);
    expect(c.list.some((e) => e.phase === 'open')).toBe(true);
  });
});
