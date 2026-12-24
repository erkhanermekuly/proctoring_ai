/**
 * «Посторонний голос» (MULTIPLE_SPEAKERS): в микрофоне слышна речь, а губы единственного человека
 * в кадре при этом неподвижны — значит, говорит не он. Содержание речи и личность говорящего не
 * определяются; наружу выходит только событие.
 *
 * Решение принимается по самому короткому последнему отрезку, в котором набралось достаточно и
 * речи, и измерений губ. Если лица не видно, оно повёрнуто или людей несколько, ответа нет:
 * неизвестность нарушением не считается (для неё есть FACE_MISSING и MULTIPLE_FACES). Пороги
 * подобраны на записях с веб-камер, см. docs/ai/model-cards.md, раздел 5.2.
 */
import type { ClientEvent, ProctoringEventType } from "../events";
import { OUTSIDER_VOICE_VERSION, VOICE_FRAME_MS } from "./voiceModel";

export const OUTSIDER_VOICE_EVENT = "MULTIPLE_SPEAKERS" satisfies ProctoringEventType;

export interface OutsiderVoiceOptions {
  /** Вероятность, с которой кадр звука считается речью. */
  speechThreshold?: number;
  /** Сколько речи (без пауз) нужно для решения, мс. */
  speechMs?: number;
  /** За какое время речь может накопиться: короткие подсказки складываются, мс. */
  windowMs?: number;
  /** Сколько измерений губ должно прийтись на эту речь. */
  minSamples?: number;
  /** Размах просвета губ (доля высоты лица), до которого губы считаются неподвижными. */
  stillRange?: number;
  /** Эпизод закончился, если постороннего голоса не слышно дольше, мс. */
  gapMs?: number;
  modelVersion?: string;
}

interface SpeechFrame {
  startedAt: number;
  endedAt: number;
  probability: number;
}

interface MouthSample {
  at: number;
  /** Просвет губ / высота лица; null — губы не видны достоверно. */
  gap: number | null;
}

/** Измерение губ относится к речи, если попало в неё или в эту окрестность, мс. */
const ALIGN_MS = 150;
/** Больше этой доли недостоверных измерений — решения нет. */
const MAX_UNKNOWN_SHARE = 0.25;

export class OutsiderVoiceDetector {
  /** Посторонний голос всё ещё слышен после события: клип evidence продлевается. */
  onActive: ((timestampMs: number) => void) | null = null;
  /** Начало и конец эпизода — для предупреждения студенту. */
  onChange: ((active: boolean) => void) | null = null;

  private speech: SpeechFrame[] = [];
  private mouth: MouthSample[] = [];
  private lastHeardAt: number | null = null;
  private readonly speechThreshold: number;
  private readonly speechMs: number;
  private readonly windowMs: number;
  private readonly minSamples: number;
  private readonly stillRange: number;
  private readonly gapMs: number;
  private readonly modelVersion: string;

  constructor(private readonly emit: (event: ClientEvent) => void, options: OutsiderVoiceOptions = {}) {
    this.speechThreshold = options.speechThreshold ?? 0.6;
    this.speechMs = options.speechMs ?? 1_600;
    this.windowMs = options.windowMs ?? 8_000;
    this.minSamples = options.minSamples ?? 9;
    this.stillRange = options.stillRange ?? 0.015;
    this.gapMs = options.gapMs ?? 10_000;
    this.modelVersion = options.modelVersion ?? OUTSIDER_VOICE_VERSION;
  }

  get active(): boolean {
    return this.lastHeardAt !== null;
  }

  observeMouth(gap: number | null, at: number): void {
    this.mouth.push({ at, gap });
    while (this.mouth[0].at < at - this.windowMs - ALIGN_MS) this.mouth.shift();
  }

  /** Вероятности речи подряд идущих кадров по 32 мс; последний закончился в `endedAt`. */
  observeSpeech(probabilities: readonly number[], endedAt: number): void {
    probabilities.forEach((probability, index) => {
      if (probability < this.speechThreshold) return;
      const end = endedAt - (probabilities.length - 1 - index) * VOICE_FRAME_MS;
      this.speech.push({ startedAt: end - VOICE_FRAME_MS, endedAt: end, probability });
    });
    const cutoff = endedAt - this.windowMs;
    this.speech = this.speech.filter((frame) => frame.startedAt >= cutoff);
    this.mouth = this.mouth.filter((sample) => sample.at >= cutoff - ALIGN_MS);
    if (this.lastHeardAt !== null && endedAt - this.lastHeardAt > this.gapMs) {
      this.lastHeardAt = null;
      this.onChange?.(false);
    }
    // Проверяется только новая речь: в тишине прежний вывод не повторяется.
    const newest = this.speech.at(-1);
    if (newest && newest.endedAt > endedAt - probabilities.length * VOICE_FRAME_MS) this.evaluate(endedAt);
  }

  /** Забыть накопленное: до начала попытки речь рядом — не событие. */
  reset(): void {
    this.speech = [];
    this.mouth = [];
    if (this.lastHeardAt === null) return;
    this.lastHeardAt = null;
    this.onChange?.(false);
  }

  private evaluate(now: number): void {
    // Самый короткий последний отрезок, где хватает и речи, и измерений губ.
    let duration = 0;
    let probability = 0;
    let known = 0;
    let unknown = 0;
    let low = Infinity;
    let high = -Infinity;
    let next = this.mouth.length - 1;
    for (let index = this.speech.length - 1; index >= 0; index -= 1) {
      const frame = this.speech[index];
      duration += VOICE_FRAME_MS;
      probability += frame.probability;
      while (next >= 0 && this.mouth[next].at > frame.endedAt + ALIGN_MS) next -= 1;
      for (; next >= 0 && this.mouth[next].at >= frame.startedAt - ALIGN_MS; next -= 1) {
        const { gap } = this.mouth[next];
        if (gap === null) {
          unknown += 1;
          continue;
        }
        known += 1;
        low = Math.min(low, gap);
        high = Math.max(high, gap);
      }
      // Губы двигались: говорит (или может говорить) сам студент.
      if (high - low > this.stillRange) return;
      if (duration < this.speechMs || known < this.minSamples) continue;
      if (unknown > (known + unknown) * MAX_UNKNOWN_SHARE) return;
      this.heard(frame.startedAt, now, {
        probability: probability / (this.speech.length - index),
        speechMs: duration,
        lipRange: high - low,
        samples: known,
        quality: known / (known + unknown),
      });
      return;
    }
  }

  private heard(
    startedAt: number,
    now: number,
    measured: { probability: number; speechMs: number; lipRange: number; samples: number; quality: number },
  ): void {
    const first = this.lastHeardAt === null;
    this.lastHeardAt = now;
    if (!first) {
      this.onActive?.(now);
      return;
    }
    this.onChange?.(true);
    this.emit({
      event_type: OUTSIDER_VOICE_EVENT,
      source: "client_ai",
      started_at: new Date(startedAt).toISOString(),
      ended_at: new Date(now).toISOString(),
      severity: "high",
      // Чем ближе движение губ к порогу, тем ниже уверенность.
      confidence: Math.min(1, measured.probability * (1 - 0.3 * (measured.lipRange / this.stillRange))),
      quality_score: measured.quality,
      model_version: this.modelVersion,
      payload: {
        reason: "speech_without_lip_movement",
        duration_ms: Math.round(now - startedAt),
        speech_ms: Math.round(measured.speechMs),
        lip_range: Number(measured.lipRange.toFixed(4)),
        lip_samples: measured.samples,
      },
    });
  }
}
