/**
 * Чувствительность AI-прокторинга — порт OpenProctorAI 1:1 (utils/proctoringSensitivity.ts, ADR-022).
 * Слайдеры 0–100 (выше — строже) переводятся в пороги и дебаунсы линейной интерполяцией.
 * В отличие от OpenProctorAI значения берутся из политики и фиксируются на старте сессии (ADR-007),
 * а не перечитываются из глобальных настроек каждые 10 с.
 */

export interface SensitivityConfig {
  gazeSensitivity: number;
  headMovementSensitivity: number;
  phoneDetectionSensitivity: number;
  multiplePersonSensitivity: number;
  audioSensitivity: number;
  tabSwitchSensitivity: number;
  /** Базовый порог COCO-SSD (0.10–0.85). */
  objectConfidence: number;
  /** Детекция шума/голоса (cfg.detectNoise). */
  detectNoise: boolean;
}

/** Значения по умолчанию — DEFAULT_PROCTORING_CONFIG OpenProctorAI. */
export const DEFAULT_SENSITIVITY: Readonly<SensitivityConfig> = {
  gazeSensitivity: 55,
  headMovementSensitivity: 55,
  phoneDetectionSensitivity: 60,
  multiplePersonSensitivity: 65,
  audioSensitivity: 55,
  tabSwitchSensitivity: 70,
  objectConfidence: 0.25,
  detectNoise: true,
};

export interface RuntimeSensitivityThresholds {
  headOffsetThreshold: number;
  eyeOffsetThreshold: number;
  multipleFaceScoreThreshold: number;
  audioRmsThreshold: number;
  audioViolationDebounceMs: number;
  tabSwitchDebounceMs: number;
  gazeViolationDebounceMs: number;
  objectViolationDebounceMs: number;
  multipleFacesViolationDebounceMs: number;
  objectDetectionMinScore: number;
  phoneObserveMultiplier: number;
  phoneTriggerMultiplier: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toUnitSensitivity(value: number): number {
  return clamp(value, 0, 100) / 100;
}

function lerp(lo: number, hi: number, t: number): number {
  return lo + (hi - lo) * t;
}

export function deriveRuntimeSensitivityThresholds(cfg: SensitivityConfig): RuntimeSensitivityThresholds {
  const gazeS = toUnitSensitivity(cfg.gazeSensitivity);
  const headS = toUnitSensitivity(cfg.headMovementSensitivity);
  const phoneS = toUnitSensitivity(cfg.phoneDetectionSensitivity);
  const multiS = toUnitSensitivity(cfg.multiplePersonSensitivity);
  const audioS = toUnitSensitivity(cfg.audioSensitivity);
  const tabS = toUnitSensitivity(cfg.tabSwitchSensitivity);

  return {
    // выше чувствительность → ниже пороги → строже
    headOffsetThreshold: lerp(0.24, 0.1, headS),
    eyeOffsetThreshold: lerp(0.18, 0.07, gazeS),
    // ниже порог детектора лиц — учитываются более слабые лица (строже)
    multipleFaceScoreThreshold: lerp(0.45, 0.2, multiS),
    // RMS-порог шума микрофона
    audioRmsThreshold: lerp(0.045, 0.018, audioS),
    // выше чувствительность → короче окна дебаунса
    audioViolationDebounceMs: Math.round(lerp(10000, 3000, audioS)),
    tabSwitchDebounceMs: Math.round(lerp(4000, 600, tabS)),
    gazeViolationDebounceMs: Math.round(lerp(14000, 4000, gazeS)),
    objectViolationDebounceMs: Math.round(lerp(14000, 5000, phoneS)),
    multipleFacesViolationDebounceMs: Math.round(lerp(7000, 2000, multiS)),
    objectDetectionMinScore: cfg.objectConfidence,
    // множители классовых порогов телефона/предметов
    phoneObserveMultiplier: lerp(1.35, 0.65, phoneS),
    phoneTriggerMultiplier: lerp(1.3, 0.7, phoneS),
  };
}

export function scaleThreshold(base: number, multiplier: number, min: number, max: number): number {
  return clamp(base * multiplier, min, max);
}

/** Ключи API (snake_case, policy.sensitivity) → внутренние. */
const SENSITIVITY_KEYS: Record<Exclude<keyof SensitivityConfig, 'detectNoise'>, string> = {
  gazeSensitivity: 'gaze_sensitivity',
  headMovementSensitivity: 'head_movement_sensitivity',
  phoneDetectionSensitivity: 'phone_detection_sensitivity',
  multiplePersonSensitivity: 'multiple_person_sensitivity',
  audioSensitivity: 'audio_sensitivity',
  tabSwitchSensitivity: 'tab_switch_sensitivity',
  objectConfidence: 'object_confidence',
};

/** requirements.sensitivity (snake_case или camelCase) → SensitivityConfig с дефолтами и границами. */
export function resolveSensitivity(input: Record<string, unknown> | null | undefined): SensitivityConfig {
  const out: SensitivityConfig = { ...DEFAULT_SENSITIVITY };
  if (!input) return out;
  for (const key of Object.keys(SENSITIVITY_KEYS) as (keyof typeof SENSITIVITY_KEYS)[]) {
    const raw = input[SENSITIVITY_KEYS[key]] ?? input[key];
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    out[key] = key === 'objectConfidence' ? clamp(raw, 0.1, 0.85) : clamp(raw, 0, 100);
  }
  const noise = input.detect_noise ?? input.detectNoise;
  if (typeof noise === 'boolean') out.detectNoise = noise;
  return out;
}
