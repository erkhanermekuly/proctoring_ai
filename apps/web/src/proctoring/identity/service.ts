/**
 * Логика локальной сверки (план, P0-05), которую выполняет воркер `identity.worker.ts`.
 * Признаки лица существуют только здесь и только на время вычисления; наружу возвращается
 * решение MATCH / MISMATCH / UNUSABLE / UNAVAILABLE.
 */
import { buildTemplate, cosine, decide, isEmbedding, wipe, type IdentityDecision } from "./embedding";
import { CROP_SIZE } from "./identityModel";
import { openTemplate, saveTemplate } from "./templateStore";

/** Сколько пригодных кадров нужно для шаблона (регистрация и опорный снимок попытки). */
export const TEMPLATE_FRAMES = 3;
const CROP_BYTES = CROP_SIZE * CROP_SIZE * 4;

export type EnrollResult =
  | { ok: true; expiresAt: number }
  | { ok: false; reason: "UNUSABLE" | "INCONSISTENT" | "UNAVAILABLE" };

export type RememberResult = { ok: true } | { ok: false; reason: "UNUSABLE" | "INCONSISTENT" | "UNAVAILABLE" };

export interface VerifyResult {
  decision: IdentityDecision;
  /** NO_TEMPLATE — доверенного шаблона нет; BASELINE — кадр вошёл в опорный снимок попытки. */
  reason?: "NO_TEMPLATE" | "BASELINE" | "ENGINE";
}

export interface Embedder {
  embed(rgba: Uint8ClampedArray | Uint8Array): Promise<Float32Array>;
}

export interface TemplateSource {
  open(owner: string): Promise<Float32Array | null>;
  save(owner: string, template: Float32Array, ttlMs: number): Promise<{ expiresAt: number }>;
}

const STORE: TemplateSource = { open: openTemplate, save: saveTemplate };

function pixels(crop: ArrayBuffer | Uint8ClampedArray | Uint8Array): Uint8Array | null {
  const view = crop instanceof ArrayBuffer ? new Uint8Array(crop) : new Uint8Array(crop.buffer, crop.byteOffset, crop.byteLength);
  return view.length === CROP_BYTES ? view : null;
}

export class IdentityService {
  private owner: string | null = null;
  private template: Float32Array | null = null;
  /** Шаблон загружен из защищённого хранилища (а не снят в начале попытки). */
  private trusted = false;
  private baseline: Float32Array[] = [];

  constructor(
    private readonly engine: Embedder,
    private readonly store: TemplateSource = STORE,
  ) {}

  /** Регистрация устройства: шаблон из нескольких согласованных кадров сохраняется зашифрованным. */
  async enroll(owner: string, crops: ArrayBuffer[], ttlMs: number): Promise<EnrollResult> {
    const frames = crops.map(pixels);
    if (frames.length < TEMPLATE_FRAMES || frames.some((frame) => frame === null)) return { ok: false, reason: "UNUSABLE" };
    const samples: Float32Array[] = [];
    try {
      for (const frame of frames) samples.push(await this.engine.embed(frame!));
      const template = buildTemplate(samples);
      if (!template) return { ok: false, reason: "INCONSISTENT" };
      try {
        const saved = await this.store.save(owner, template, ttlMs);
        this.forget();
        return { ok: true, expiresAt: saved.expiresAt };
      } finally {
        wipe(template);
      }
    } catch {
      return { ok: false, reason: "UNAVAILABLE" };
    } finally {
      wipe(...samples);
      frames.forEach((frame) => frame?.fill(0));
    }
  }

  /**
   * HYBRID_IDENTITY: опорный шаблон одной попытки (`owner` — ключ попытки) только в памяти
   * воркера. Хранилище устройства не читается и не пишется; `forget()` стирает шаблон.
   */
  async remember(owner: string, crops: ArrayBuffer[]): Promise<RememberResult> {
    const frames = crops.map(pixels);
    const samples: Float32Array[] = [];
    try {
      if (frames.length < TEMPLATE_FRAMES || frames.some((frame) => frame === null)) return { ok: false, reason: "UNUSABLE" };
      for (const frame of frames) samples.push(await this.engine.embed(frame!));
      const template = buildTemplate(samples);
      if (!template) return { ok: false, reason: "INCONSISTENT" };
      this.forget();
      this.owner = owner;
      this.template = template;
      return { ok: true };
    } catch {
      return { ok: false, reason: "UNAVAILABLE" };
    } finally {
      wipe(...samples);
      frames.forEach((frame) => frame?.fill(0));
    }
  }

  /**
   * Сверка кадра с шаблоном владельца. `baseline` (во время попытки без доверенного шаблона):
   * первые согласованные кадры образуют опорный снимок в памяти воркера — он подтверждает
   * только непрерывность присутствия и не сохраняется.
   */
  async verify(owner: string, crop: ArrayBuffer, options: { baseline?: boolean; memoryOnly?: boolean } = {}): Promise<VerifyResult> {
    const frame = pixels(crop);
    if (!frame) return { decision: "UNUSABLE" };
    let sample: Float32Array | null = null;
    try {
      if (options.memoryOnly && (this.owner !== owner || !this.template)) return { decision: "UNAVAILABLE", reason: "NO_TEMPLATE" };
      if (this.owner !== owner) {
        this.forget();
        this.owner = owner;
        this.template = await this.store.open(owner);
        this.trusted = this.template !== null;
      }
      if (!this.template && !options.baseline) return { decision: "UNAVAILABLE", reason: "NO_TEMPLATE" };
      sample = await this.engine.embed(frame);
      if (!isEmbedding(sample)) return { decision: "UNUSABLE" };
      if (this.template) return { decision: decide(cosine(sample, this.template)) };
      // Опорный снимок: кадр, не согласованный с уже набранными, начинает набор заново.
      if (this.baseline.some((kept) => decide(cosine(kept, sample!)) === "MISMATCH")) {
        wipe(...this.baseline);
        this.baseline = [];
      }
      this.baseline.push(sample);
      sample = null;
      if (this.baseline.length >= TEMPLATE_FRAMES) {
        this.template = buildTemplate(this.baseline);
        wipe(...this.baseline);
        this.baseline = [];
      }
      return { decision: "UNUSABLE", reason: "BASELINE" };
    } catch {
      return { decision: "UNAVAILABLE", reason: "ENGINE" };
    } finally {
      wipe(sample);
      frame.fill(0);
    }
  }

  /** Есть ли у владельца доверенный (сохранённый при регистрации) шаблон. */
  get hasTrustedTemplate(): boolean {
    return this.trusted && this.template !== null;
  }

  /** Освобождает временные признаки и расшифрованный шаблон (выход из попытки, смена владельца). */
  forget(): void {
    wipe(this.template, ...this.baseline);
    this.template = null;
    this.trusted = false;
    this.baseline = [];
    this.owner = null;
  }
}
