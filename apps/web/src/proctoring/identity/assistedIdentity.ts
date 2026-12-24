/**
 * Фоновая сверка личности для SERVER_ASSISTED: постоянную работу выполняет устройство студента,
 * сервер подключается редко. Одна серверная сверка стоит около 40 мс процессора, поэтому поток
 * кадров от каждого студента ограничивал число одновременных экзаменов.
 *
 * 1. Первый пригодный кадр попытки проверяет сервер — по снимку перед экзаменом или эталону.
 * 2. После ответа MATCH устройство само сравнивает лицо с опорным снимком этой попытки. Опорный
 *    снимок собирается только после подтверждения сервера, поэтому чужое лицо им не станет.
 * 3. Сервер спрашивают снова, если устройство увидело другое лицо, если локальная модель не
 *    работает и для редкой контрольной сверки.
 *
 * Несовпадение возвращается только по решению сервера: у него доверенный снимок, а ошибка
 * локальной модели не должна становиться обвинением.
 */
import type { IdentityProbeResult } from "../identityMonitor";
import type { VerifyResult } from "./service";

/** Контрольная серверная сверка при исправной локальной модели (± 20 %, чтобы группа не шла разом). */
export const SERVER_ANCHOR_MS = 5 * 60_000;
/** Серверная сверка, пока локальная модель загружается или недоступна в этом браузере. */
export const SERVER_FALLBACK_MS = 15_000;
/** Повтор после сетевой ошибки и при отсутствии эталона на сервере. */
export const SERVER_RETRY_MS = 15_000;
export const SERVER_NO_REFERENCE_MS = 60_000;
/** Кадр непригоден для сервера: пауза удваивается до предела. */
const UNUSABLE_BASE_MS = 3_000;
const UNUSABLE_MAX_MS = 60_000;
/** Нижняя граница между двумя серверными сверками одной попытки. */
const SERVER_MIN_GAP_MS = 1_000;

export interface AssistedIdentityOptions {
  /** Сверка выровненного лица на устройстве; UNAVAILABLE — модель не готова или не работает. */
  verifyLocally: (crop: ArrayBuffer) => Promise<VerifyResult>;
  /** Забыть опорный снимок попытки в памяти воркера. */
  forgetBaseline: () => void;
  /** Снимок камеры для серверной сверки или null, если кадра нет. */
  grabPhoto: () => Promise<Blob | null>;
  askServer: (photo: Blob) => Promise<IdentityProbeResult>;
  now?: () => number;
  random?: () => number;
}

const UNDECIDED: IdentityProbeResult = { decision: "UNUSABLE", similarity: null };

export class AssistedIdentity {
  /** Последнее решение сервера — MATCH: локальной сверке можно доверять. */
  private confirmed = false;
  private anchorAt = 0;
  private serverAllowedAt = 0;
  private lastServerAt = -Infinity;
  private lastLocalAt = -Infinity;
  private unusable = 0;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly options: AssistedIdentityOptions) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  async check(crop: ArrayBuffer | null): Promise<IdentityProbeResult> {
    if (!this.confirmed || this.now() >= this.anchorAt) {
      const answer = await this.server();
      // Плановая сверка не удалась (нет сети, плохой кадр): устройство продолжает само.
      if (!this.confirmed || answer.decision !== "UNUSABLE") return answer;
    }
    const local: VerifyResult = crop ? await this.options.verifyLocally(crop) : { decision: "UNAVAILABLE" };
    if (local.decision === "UNAVAILABLE") {
      const idleSince = Math.max(this.lastLocalAt, this.lastServerAt);
      return this.now() - idleSince >= SERVER_FALLBACK_MS ? this.server() : UNDECIDED;
    }
    this.lastLocalAt = this.now();
    if (local.decision !== "MISMATCH") return { decision: local.decision, similarity: null };
    const answer = await this.server();
    // Сервер узнал студента: опорный снимок устройства неудачен и собирается заново.
    if (answer.decision === "MATCH") this.options.forgetBaseline();
    return answer;
  }

  /** Серверная сверка; UNUSABLE — решения нет (пауза, сеть, нет эталона, кадр непригоден). */
  private async server(): Promise<IdentityProbeResult> {
    if (this.now() < this.serverAllowedAt) return UNDECIDED;
    const photo = await this.options.grabPhoto();
    if (!photo) return UNDECIDED;
    this.lastServerAt = this.now();
    let answer: IdentityProbeResult;
    try {
      answer = await this.options.askServer(photo);
    } catch {
      this.pause(SERVER_RETRY_MS);
      return UNDECIDED;
    }
    if (answer.decision === "UNAVAILABLE") {
      this.pause(answer.retryAfterMs ?? SERVER_NO_REFERENCE_MS);
      return UNDECIDED;
    }
    if (answer.decision === "UNUSABLE") {
      this.pause(Math.min(UNUSABLE_MAX_MS, UNUSABLE_BASE_MS * 2 ** this.unusable));
      this.unusable += 1;
      return UNDECIDED;
    }
    this.unusable = 0;
    this.pause(SERVER_MIN_GAP_MS);
    if (answer.decision === "MATCH") {
      this.confirmed = true;
      this.anchorAt = this.now() + SERVER_ANCHOR_MS * (0.8 + 0.4 * this.random());
    } else {
      // Пока сервер не узнает студента снова, решает только он; опорный снимок не используется.
      this.confirmed = false;
      this.options.forgetBaseline();
    }
    return answer;
  }

  private pause(ms: number): void {
    this.serverAllowedAt = this.now() + ms;
  }
}
