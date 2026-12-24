/**
 * Клиент воркера локальной сверки для основного потока. Признаки лица в основной поток не
 * возвращаются: только решение. `stop()` освобождает шаблон в памяти воркера и завершает его.
 */
import type { IdentityRequest, IdentityResponse } from "./protocol";
import type { EnrollResult, RememberResult, VerifyResult } from "./service";

export type LocalIdentityStatus = "starting" | "ready" | "unavailable" | "stopped";

const UNAVAILABLE: VerifyResult = { decision: "UNAVAILABLE", reason: "ENGINE" };

export class LocalIdentity {
  status: LocalIdentityStatus = "starting";
  reason: string | null = null;
  modelVersion: string | null = null;
  readonly ready: Promise<boolean>;
  private worker: Worker | null;
  private counter = 0;
  private readonly waiting = new Map<number, (response: IdentityResponse | null) => void>();
  private resolveReady: (ready: boolean) => void = () => undefined;

  constructor(createWorker: () => Worker = defaultWorker) {
    this.ready = new Promise((resolve) => {
      this.resolveReady = resolve;
    });
    try {
      this.worker = createWorker();
    } catch {
      this.worker = null;
      this.fail("WORKER_UNAVAILABLE");
      return;
    }
    this.worker.onmessage = (event: MessageEvent<IdentityResponse>) => this.handle(event.data);
    this.worker.onerror = () => this.fail("WORKER_FAILED");
    this.post({ type: "init" });
  }

  /** Регистрация: шаблон считается, шифруется и сохраняется в воркере. */
  async enroll(owner: string, crops: ArrayBuffer[], ttlMs: number): Promise<EnrollResult> {
    if (!(await this.ready)) return { ok: false, reason: "UNAVAILABLE" };
    const response = await this.request({ type: "enroll", id: (this.counter += 1), owner, crops, ttlMs }, crops);
    return response?.type === "enrolled" ? response.result : { ok: false, reason: "UNAVAILABLE" };
  }

  /** Опорный шаблон попытки только в памяти воркера (HYBRID_IDENTITY). */
  async remember(owner: string, crops: ArrayBuffer[]): Promise<RememberResult> {
    if (!(await this.ready)) return { ok: false, reason: "UNAVAILABLE" };
    const response = await this.request({ type: "remember", id: (this.counter += 1), owner, crops }, crops);
    return response?.type === "remembered" ? response.result : { ok: false, reason: "UNAVAILABLE" };
  }

  /** Сверка только с шаблоном в памяти: без него — UNAVAILABLE, новый опорный снимок не создаётся. */
  async verifyRemembered(owner: string, crop: ArrayBuffer): Promise<VerifyResult> {
    if (!(await this.ready)) return UNAVAILABLE;
    const response = await this.request({ type: "verify", id: (this.counter += 1), owner, crop, memoryOnly: true }, [crop]);
    return response?.type === "verified" ? response.result : UNAVAILABLE;
  }

  async verify(owner: string, crop: ArrayBuffer, baseline = false): Promise<VerifyResult> {
    if (!(await this.ready)) return UNAVAILABLE;
    const response = await this.request({ type: "verify", id: (this.counter += 1), owner, crop, baseline }, [crop]);
    return response?.type === "verified" ? response.result : UNAVAILABLE;
  }

  /** Стирает шаблон и опорный снимок в памяти воркера; воркер продолжает работу. */
  forget(): void {
    this.post({ type: "release" });
  }

  /** Освобождает шаблон и временные признаки, завершает воркер. */
  stop(): void {
    if (this.status === "stopped") return;
    this.post({ type: "release" });
    this.worker?.terminate();
    this.worker = null;
    this.status = "stopped";
    this.resolveReady(false);
    this.waiting.forEach((resolve) => resolve(null));
    this.waiting.clear();
  }

  private request(message: Extract<IdentityRequest, { id: number }>, transfer: ArrayBuffer[]): Promise<IdentityResponse | null> {
    return new Promise((resolve) => {
      if (!this.worker) return resolve(null);
      this.waiting.set(message.id, resolve);
      this.post(message, transfer);
    });
  }

  private post(message: IdentityRequest, transfer: ArrayBuffer[] = []): void {
    try {
      this.worker?.postMessage(message, transfer);
    } catch {
      this.fail("WORKER_FAILED");
    }
  }

  private handle(message: IdentityResponse): void {
    if (message.type === "ready") {
      this.status = "ready";
      this.modelVersion = message.modelVersion;
      this.resolveReady(true);
    } else if (message.type === "unavailable") {
      this.fail(message.reason);
    } else {
      const resolve = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      resolve?.(message);
    }
  }

  private fail(reason: string): void {
    if (this.status === "stopped") return;
    this.status = "unavailable";
    this.reason = reason;
    this.resolveReady(false);
    this.waiting.forEach((resolve) => resolve(null));
    this.waiting.clear();
  }
}

function defaultWorker(): Worker {
  return new Worker(new URL("./identity.worker.ts", import.meta.url), { type: "module" });
}
