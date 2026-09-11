/**
 * Предметы в кадре — порт OpenProctorAI 1:1 (services/cocoSsdService.ts, StudentDashboard.tsx, ADR-022):
 * COCO-SSD в 4 прохода (весь кадр, центр 62 %, верхние углы 55 % — телефон у уха), дедупликация по IoU,
 * классовые пороги «наблюдение/срабатывание» и окно наблюдений 6.5 с.
 */
import { scaleThreshold, type RuntimeSensitivityThresholds } from './sensitivity';

export interface CocoDetection {
  class: string;
  score: number;
  /** [x, y, width, height] */
  bbox: [number, number, number, number];
}

export interface ScoredClass {
  class: string;
  score: number;
}

export type ObjectViolationType = 'phone_detected' | 'object_detected';

export interface PhoneRule {
  observeThreshold: number;
  triggerThreshold: number;
  /** Код предупреждения студенту (i18n) и исходный текст OpenProctorAI. */
  code: 'phone' | 'smart_device' | 'forbidden_object';
  message: string;
}

export const OBJECT_MAX_BOXES = 40;
export const DEDUP_IOU = 0.4;
/** Окно накопления наблюдений телефоноподобных предметов. */
export const PHONE_EVIDENCE_WINDOW_MS = 6500;

const MSG_PHONE = 'Обнаружен телефон (запрещённый предмет)';
const MSG_SMART = 'Обнаружено смарт-устройство (запрещённый предмет)';
const MSG_OBJECT = 'Обнаружен запрещённый предмет в руках';
export const MSG_UNKNOWN_OBJECT = 'Обнаружен посторонний предмет';

/** Класс COCO → тип нарушения OpenProctorAI (remote/mouse/keyboard/tv засчитываются как телефон — как в оригинале). */
export const OBJECT_TYPE_MAP: Readonly<Record<string, ObjectViolationType>> = {
  'cell phone': 'phone_detected',
  remote: 'phone_detected',
  mouse: 'phone_detected',
  keyboard: 'phone_detected',
  book: 'object_detected',
  tv: 'phone_detected',
};

export function buildPhoneRules(t: RuntimeSensitivityThresholds): Record<string, PhoneRule> {
  const o = t.phoneObserveMultiplier;
  const g = t.phoneTriggerMultiplier;
  return {
    'cell phone': { observeThreshold: scaleThreshold(0.08, o, 0.05, 0.5), triggerThreshold: scaleThreshold(0.1, g, 0.06, 0.55), code: 'phone', message: MSG_PHONE },
    remote: { observeThreshold: scaleThreshold(0.14, o, 0.06, 0.55), triggerThreshold: scaleThreshold(0.18, g, 0.08, 0.65), code: 'smart_device', message: MSG_SMART },
    mouse: { observeThreshold: scaleThreshold(0.16, o, 0.08, 0.6), triggerThreshold: scaleThreshold(0.2, g, 0.1, 0.7), code: 'smart_device', message: MSG_SMART },
    keyboard: { observeThreshold: scaleThreshold(0.18, o, 0.09, 0.65), triggerThreshold: scaleThreshold(0.24, g, 0.12, 0.75), code: 'smart_device', message: MSG_SMART },
    book: { observeThreshold: scaleThreshold(0.18, o, 0.09, 0.65), triggerThreshold: scaleThreshold(0.24, g, 0.12, 0.75), code: 'forbidden_object', message: MSG_OBJECT },
    tv: { observeThreshold: scaleThreshold(0.18, o, 0.09, 0.65), triggerThreshold: scaleThreshold(0.24, g, 0.12, 0.75), code: 'smart_device', message: MSG_SMART },
  };
}

export function bboxIoU(a: [number, number, number, number], b: [number, number, number, number]): number {
  const ax2 = a[0] + a[2];
  const ay2 = a[1] + a[3];
  const bx2 = b[0] + b[2];
  const by2 = b[1] + b[3];
  const ix1 = Math.max(a[0], b[0]);
  const iy1 = Math.max(a[1], b[1]);
  const ix2 = Math.min(ax2, bx2);
  const iy2 = Math.min(ay2, by2);
  const inter = Math.max(0, ix2 - ix1) * Math.max(0, iy2 - iy1);
  if (inter === 0) return 0;
  return inter / (a[2] * a[3] + b[2] * b[3] - inter);
}

/** Удаляет дубликаты между проходами: оставляет более уверенную рамку того же класса при IoU > порога. */
export function deduplicateDetections(detections: readonly CocoDetection[], iouThreshold = DEDUP_IOU): CocoDetection[] {
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  const kept: CocoDetection[] = [];
  for (const det of sorted) {
    if (!kept.some((k) => k.class === det.class && bboxIoU(det.bbox, k.bbox) > iouThreshold)) kept.push(det);
  }
  return kept;
}

/** Итог мультипрохода: dedup → фильтр по minScore → сортировка по убыванию. */
export function mergePasses(passes: readonly (readonly CocoDetection[])[], minScore: number): ScoredClass[] {
  return deduplicateDetections(passes.flat(), DEDUP_IOU)
    .filter((d) => d.score >= minScore)
    .sort((a, b) => b.score - a.score)
    .map((d) => ({ class: d.class, score: d.score }));
}

/** Кропы для проходов 2–4 в координатах источника: центр 62 %, верх-право и верх-лево 55 %. */
export function passCrops(w: number, h: number): { center: [number, number, number, number]; upperRight: [number, number, number, number]; upperLeft: [number, number, number, number] } {
  const cW = Math.round(w * 0.62);
  const cH = Math.round(h * 0.62);
  const qW = Math.round(w * 0.55);
  const qH = Math.round(h * 0.55);
  return {
    center: [Math.round((w - cW) / 2), Math.round((h - cH) / 2), cW, cH],
    upperRight: [w - qW, 0, qW, qH],
    upperLeft: [0, 0, qW, qH],
  };
}

export interface SuspiciousObject {
  class: string;
  score: number;
  count: number;
}

export interface PhoneObservation {
  /** Телефоноподобные предметы текущей проверки выше порога наблюдения (по убыванию score). */
  phoneLike: ScoredClass[];
  /** Классы, для которых сработало правило (maxScore ≥ trigger или ≥ 2 наблюдений в окне), по убыванию. */
  suspicious: SuspiciousObject[];
}

/** Окно наблюдений телефоноподобных предметов (phoneEvidenceRef OpenProctorAI). */
export class PhoneEvidenceWindow {
  private evidence: Array<{ label: string; score: number; ts: number }> = [];

  observe(detections: readonly ScoredClass[], rules: Readonly<Record<string, PhoneRule>>, now: number): PhoneObservation {
    const phoneLike = detections
      .filter((d) => Boolean(rules[d.class]))
      .filter((d) => d.score >= rules[d.class]!.observeThreshold)
      .sort((a, b) => b.score - a.score);
    for (const d of phoneLike) this.evidence.push({ label: d.class, score: d.score, ts: now });
    this.evidence = this.evidence.filter((e) => now - e.ts <= PHONE_EVIDENCE_WINDOW_MS);
    const grouped: Record<string, { count: number; maxScore: number }> = {};
    for (const e of this.evidence) {
      const g = (grouped[e.label] ??= { count: 0, maxScore: 0 });
      g.count += 1;
      g.maxScore = Math.max(g.maxScore, e.score);
    }
    const suspicious = Object.entries(grouped)
      .filter(([label, stats]) => {
        const rule = rules[label];
        return !!rule && (stats.maxScore >= rule.triggerThreshold || stats.count >= 2);
      })
      .map(([label, stats]) => ({ class: label, score: stats.maxScore, count: stats.count }))
      .sort((a, b) => b.score - a.score || b.count - a.count);
    return { phoneLike, suspicious };
  }

  reset(): void {
    this.evidence = [];
  }
}
