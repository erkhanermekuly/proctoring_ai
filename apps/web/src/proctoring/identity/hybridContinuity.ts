/**
 * Непрерывность личности во время попытки HYBRID_IDENTITY (A06, ADR-013, HYB-04).
 *
 * Кадры сравниваются на устройстве с опорным шаблоном попытки (`attemptTemplate.ts`). Шаблон
 * строится из тех же кадров, по которым личность подтвердил сервер; если личность подтвердил
 * сотрудник — из первых пригодных кадров до старта экзамена. Позже шаблон не создаётся заново:
 * после перезагрузки вкладки за компьютером мог оказаться другой человек. Потеря шаблона или
 * модели — техническая неопределённость (`onLost`), её разбирает сотрудник; серверная
 * биометрия не повторяется.
 */
import { attemptTemplate, holdAttemptTemplate, type AttemptTemplate } from "./attemptTemplate";
import type { IdentityProbeResult } from "../identityMonitor";
import { collectCrops } from "./localCheck";
import { TEMPLATE_FRAMES } from "./service";

/** Сколько после старта можно достраивать шаблон, начатый до него (быстрое нажатие «Начать»). */
export const ESTABLISH_GRACE_MS = 60_000;
const COLLECT_TIMEOUT_MS = 5_000;
const ENGINE_FAILURES = 3;
const RETRY_MS = 30_000;

export interface HybridContinuityOptions {
  sessionId: string;
  /** Попытка уже идёт (вкладку перезагрузили): шаблон может быть только прежним. */
  resumed: boolean;
  /** Способ подтверждения личности по записи сервера. */
  confirmationMethod: () => Promise<string | null>;
  onLost: () => void;
  now?: () => number;
  hold?: (sessionId: string, crops: ArrayBuffer[]) => AttemptTemplate;
}

const UNUSABLE: IdentityProbeResult = { decision: "UNUSABLE", similarity: null };
const UNAVAILABLE: IdentityProbeResult = { decision: "UNAVAILABLE", similarity: null, retryAfterMs: RETRY_MS };

export class HybridContinuity {
  lost = false;
  private startedAt: number | null = null;
  private established = false;
  private failures = 0;
  private readonly now: () => number;

  constructor(private readonly options: HybridContinuityOptions) {
    this.now = options.now ?? Date.now;
    this.established = attemptTemplate(options.sessionId) !== null;
  }

  /** До старта кадры нужны только для построения шаблона. */
  get needsTemplate(): boolean {
    return !this.lost && !this.established;
  }

  /** Экзамен начался (или продолжен): с этого момента новый шаблон не начинается. */
  begin(): void {
    this.startedAt ??= this.now();
    if (this.options.resumed && attemptTemplate(this.options.sessionId) === null) this.lose();
  }

  /** `crop` — выровненное лицо пригодного кадра, `next` — следующий такой кадр или null. */
  async probe(crop: ArrayBuffer, next: () => Promise<ArrayBuffer | null>): Promise<IdentityProbeResult> {
    if (this.lost) return UNAVAILABLE;
    const held = attemptTemplate(this.options.sessionId);
    if (!held) return this.establish(crop, next);
    if (!(await held.ready)) return UNUSABLE; // шаблон не получился и уже снят: следующий кадр решит
    this.established = true;
    const result = await held.identity.verifyRemembered(this.options.sessionId, crop);
    if (result.decision !== "UNAVAILABLE") {
      this.failures = 0;
      return { decision: result.decision, similarity: null };
    }
    this.failures += 1;
    if (result.reason === "NO_TEMPLATE" || this.failures >= ENGINE_FAILURES) this.lose();
    return this.lost ? UNAVAILABLE : { ...UNAVAILABLE, retryAfterMs: 2_000 };
  }

  private async establish(first: ArrayBuffer, next: () => Promise<ArrayBuffer | null>): Promise<IdentityProbeResult> {
    if (this.established || !this.mayEstablish()) return this.lose();
    // Сервер сверил лицо на шаге допуска: шаблон обязан быть оттуда. Снять новый значило бы
    // доверять тому, кто сидит у камеры сейчас. Ошибка запроса — повтор на следующем кадре.
    const method = await this.options.confirmationMethod();
    if (method !== "IN_PERSON") return this.lose();
    const crops = [first, ...(await collectCrops(async () => next(), TEMPLATE_FRAMES - 1, COLLECT_TIMEOUT_MS, this.now))];
    if (!this.mayEstablish()) return this.lose();
    if (crops.length < TEMPLATE_FRAMES) {
      crops.forEach((item) => new Uint8Array(item).fill(0));
      return UNUSABLE;
    }
    const held = (this.options.hold ?? holdAttemptTemplate)(this.options.sessionId, crops);
    if (await held.ready) {
      this.established = true;
      this.failures = 0;
    } else {
      // Разные лица в кадрах или сбой модели: несколько неудач подряд — техническая потеря.
      this.failures += 1;
      if (this.failures >= ENGINE_FAILURES) this.lose();
    }
    return UNUSABLE;
  }

  private mayEstablish(): boolean {
    if (this.options.resumed) return false;
    return this.startedAt === null || this.now() - this.startedAt <= ESTABLISH_GRACE_MS;
  }

  private lose(): IdentityProbeResult {
    if (!this.lost) {
      this.lost = true;
      this.options.onLost();
    }
    return UNAVAILABLE;
  }
}
