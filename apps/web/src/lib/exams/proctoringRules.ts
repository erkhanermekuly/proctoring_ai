/**
 * The exam's own proctoring rules (step «Правила прокторинга»). The policy's values are the
 * starting point; the first change gives the exam a full copy of its own (`exams.proctoring`),
 * «Вернуть настройки политики» drops it again. Pure functions, unit-tested.
 */
import type { ExamProctoringRules, OfflineAction, ProctoringMode, RiskProfile } from "../types";
import { DEFAULT_POLICY_SETTINGS, type PolicySettings } from "../types/accounts";

/** Order of the choices on screens (the same as in the policy form). */
export const PROCTORING_MODES: ProctoringMode[] = ["HYBRID", "FULL_AI", "RECORDED_REVIEW", "MANUAL"];
export const RISK_PROFILES: RiskProfile[] = ["LOW", "BALANCED", "STRICT", "CUSTOM"];
export const OFFLINE_ACTIONS: OfflineAction[] = ["CONTINUE", "PAUSE", "TERMINATE"];

function modeOf(value: string | undefined): ProctoringMode {
  return (PROCTORING_MODES as string[]).includes(value ?? "") ? (value as ProctoringMode) : "HYBRID";
}

function profileOf(value: string | undefined): RiskProfile {
  return (RISK_PROFILES as string[]).includes(value ?? "") ? (value as RiskProfile) : "BALANCED";
}

/** The policy's values as the exam's own rules — what the step shows until the author changes something. */
export function rulesFromPolicy(mode: string, profile: string, settings: PolicySettings): ExamProctoringRules {
  return {
    disable_ai: settings.disable_ai ?? false,
    mode: modeOf(mode),
    risk_profile: profileOf(profile),
    detectors: { ...settings.detectors },
    require_fullscreen: settings.require_fullscreen,
    allow_copy_paste: settings.allow_copy_paste,
    offline_action: settings.offline_action,
    offline_terminate_minutes: settings.offline_terminate_minutes,
    risk_weights: { ...settings.risk_weights },
  };
}

/** Rules of a saved exam (defaults for anything an older server left out); null — the exam follows the policy. */
export function rulesFromExam(raw: Partial<ExamProctoringRules> | null | undefined): ExamProctoringRules | null {
  if (!raw) return null;
  const base = rulesFromPolicy(raw.mode ?? "", raw.risk_profile ?? "", DEFAULT_POLICY_SETTINGS);
  return {
    ...base,
    disable_ai: raw.disable_ai ?? base.disable_ai,
    detectors: { ...base.detectors, ...(raw.detectors ?? {}) },
    require_fullscreen: raw.require_fullscreen ?? base.require_fullscreen,
    allow_copy_paste: raw.allow_copy_paste ?? base.allow_copy_paste,
    offline_action: raw.offline_action ?? base.offline_action,
    offline_terminate_minutes: raw.offline_terminate_minutes ?? base.offline_terminate_minutes,
    risk_weights: { ...(raw.risk_weights ?? {}) },
  };
}

/** Rules as the server stores them: the weights of signals only with the CUSTOM profile. */
export function normalizeRules(rules: ExamProctoringRules): ExamProctoringRules {
  return {
    ...rules,
    detectors: { ...rules.detectors },
    risk_weights: rules.risk_profile === "CUSTOM" ? { ...rules.risk_weights } : {},
  };
}
