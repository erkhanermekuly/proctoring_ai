/**
 * Событийная запись evidence (ТЗ §16): клип = `preMs` до и `postMs` после триггера из
 * зашифрованного кольцевого буфера. Близкие триггеры объединяются в один клип
 * (`mergeEvidenceWindows`), длина клипа ограничена ёмкостью буфера. Триггеры — клиентские
 * id событий (`c:<uuid>`): серверный id подставляется при загрузке, после подтверждения
 * события (B8).
 */
import { mergeEvidenceWindows, type EncryptedEvidenceRingBuffer, type EvidenceWindow } from "./evidenceBuffer";

export interface CaptureOptions {
  preMs: number;
  postMs: number;
  /** Не длиннее этого (кольцо хранит ограниченное окно). */
  maxClipMs: number;
  getBuffer: () => EncryptedEvidenceRingBuffer | null;
  /** Сохраняет готовый клип (в очередь загрузки). */
  store: (window: EvidenceWindow, blob: Blob, codec: string, eventTypes: string[]) => Promise<void>;
  onFailure?: (item: EvidenceWindow, reason: "NO_BUFFER" | "EMPTY" | "EXTRACT" | "QUEUE") => void;
  now?: () => number;
}

interface PendingWindow extends EvidenceWindow {
  eventTypes: string[];
}

export class EvidenceCapture {
  private pending: PendingWindow[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly options: CaptureOptions) {
    this.now = options.now ?? (() => Date.now());
  }

  /** Число окон, ждущих «после»-контекста. */
  get size(): number {
    return this.pending.length;
  }

  trigger(triggerId: string, eventType: string, at: number = this.now()): void {
    if (this.stopped) return;
    const window: PendingWindow = {
      startedAt: at - this.options.preMs,
      endedAt: at + this.options.postMs,
      triggerIds: [triggerId],
      eventTypes: [eventType],
    };
    const merged = mergeEvidenceWindows([...this.pending, window]);
    const fits = merged.every((item) => item.endedAt - item.startedAt <= this.options.maxClipMs);
    if (fits) {
      const types = new Map<string, string>();
      for (const item of [...this.pending, window]) {
        item.triggerIds.forEach((id, index) => types.set(id, item.eventTypes[index] ?? eventType));
      }
      this.pending = merged.map((item) => ({
        ...item,
        eventTypes: item.triggerIds.map((id) => types.get(id) ?? eventType),
      }));
    } else {
      this.pending = [...this.pending, window];
    }
    this.schedule();
  }

  /**
   * Эпизод продолжается (детектор всё ещё видит нарушение): окно клипа с этим типом события
   * продлевается до `untilMs`, чтобы клип покрыл весь инцидент, а не только его начало. Не
   * длиннее `maxClipMs` от начала окна: кольцо хранит ограниченное время, более долгий эпизод
   * обрезается по буферу.
   */
  extend(eventType: string, untilMs: number): void {
    if (this.stopped) return;
    const window = [...this.pending].reverse().find((item) => item.eventTypes.includes(eventType));
    if (!window) return;
    const endedAt = Math.min(untilMs, window.startedAt + this.options.maxClipMs);
    if (endedAt <= window.endedAt) return;
    window.endedAt = endedAt;
    this.schedule();
  }

  /**
   * Сохраняет окна, у которых закончился «после»-контекст; `force` — все сразу, с тем, что
   * уже записано (перед сдачей или остановкой). Выборка чанков из буфера синхронна, поэтому
   * последующий сброс буфера не портит уже начатые клипы.
   */
  finalize(force = false): Promise<void> {
    const now = this.now();
    const due = this.pending.filter((item) => force || item.endedAt <= now);
    this.pending = this.pending.filter((item) => !due.includes(item));
    const buffer = this.options.getBuffer();
    const tasks = due.map(async (item) => {
      if (!buffer) return this.options.onFailure?.(item, "NO_BUFFER");
      const endedAt = Math.min(item.endedAt, now);
      let blob: Blob;
      try {
        blob = await buffer.extract(item.startedAt, 0, Math.max(1, endedAt - item.startedAt));
      } catch { return this.options.onFailure?.(item, "EXTRACT"); }
      if (!blob.size) return this.options.onFailure?.(item, "EMPTY");
      try { await this.options.store({ ...item, endedAt }, blob, buffer.codec, item.eventTypes); }
      catch { this.options.onFailure?.(item, "QUEUE"); }
    });
    this.schedule();
    return Promise.all(tasks).then(() => undefined);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending = [];
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || !this.pending.length) return;
    const next = Math.min(...this.pending.map((item) => item.endedAt));
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.finalize();
    }, Math.max(0, next - this.now()));
  }
}
