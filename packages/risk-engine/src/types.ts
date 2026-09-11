/**
 * Типы Risk Engine (ТЗ §15). Формы `toDict()` повторяют Python-реализацию
 * (`packages/risk-engine/python/risk_engine`), ключи — snake_case.
 */
import { round6 } from './round';

export type Severity = 'low' | 'medium' | 'high';
export type RiskLevel = 'low' | 'medium' | 'high';
export type SignalCategory = 'academic' | 'technical';
export type IncidentCategory = 'academic' | 'technical';
export type ProfileName = 'low' | 'balanced' | 'strict' | 'custom';

// ---------------------------------------------------------------- события

/** Нормализованное событие (ТЗ §13, §20 proctoring_events). Время — epoch seconds (UTC). */
export interface RiskEvent {
  readonly id: string;
  readonly eventType: string;
  readonly startedAt: number;
  /** `null` — событие продолжается. */
  readonly endedAt: number | null;
  readonly confidence: number;
  readonly quality: number;
  /** Явная severity (например, PROCTOR_MANUAL); иначе берётся из каталога. */
  readonly severity?: Severity | null;
  readonly source?: string;
}

/** Параметры для {@link createRiskEvent}: значения по умолчанию как в Python-датаклассе. */
export interface RiskEventInit {
  id: string;
  eventType: string;
  startedAt: number;
  endedAt?: number | null;
  confidence?: number;
  quality?: number;
  severity?: Severity | null;
  source?: string;
}

/** Строка события в snake_case (API/БД), см. `RiskEngine.eventsFromDicts`. */
export interface RiskEventDict {
  id: string | number;
  event_type: string;
  started_at: number | string;
  ended_at?: number | string | null;
  confidence?: number | string | null;
  quality?: number | string | null;
  quality_score?: number | string | null;
  severity?: Severity | string | null;
  source?: string | null;
}

export function createRiskEvent(init: RiskEventInit): RiskEvent {
  return {
    id: init.id,
    eventType: init.eventType,
    startedAt: init.startedAt,
    endedAt: init.endedAt ?? null,
    confidence: init.confidence ?? 1.0,
    quality: init.quality ?? 1.0,
    severity: init.severity ?? null,
    source: init.source ?? 'client_ai',
  };
}

// ---------------------------------------------------------------- профиль

export interface SignalSpec {
  readonly name: string;
  readonly category: SignalCategory;
  readonly saturationSeconds: number;
  readonly confirmationSeconds: number;
}

/** Коэффициент взаимодействия пары независимых сигналов; всегда `a <= b`. */
export interface GammaEntry {
  readonly a: string;
  readonly b: string;
  readonly gamma: number;
}

/** Версионированный набор весов и порогов (ТЗ §15: version id, дата, автор). */
export interface RiskProfile {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly createdAt: string;
  readonly author: string;
  readonly windowSeconds: number;
  readonly decayTauSeconds: number;
  readonly smoothingAlpha: number;
  readonly minQuality: number;
  readonly confirmationMultiplier: number;
  readonly weights: Readonly<Record<string, number>>;
  readonly technicalWeights: Readonly<Record<string, number>>;
  /** Ключ — `gammaKey(a, b)`; порядок вставки сохраняется (как dict в Python). */
  readonly gammas: ReadonlyMap<string, GammaEntry>;
  readonly levels: Readonly<Record<string, number>>;
  readonly evidenceTrigger: number;
  readonly incidentMergeGapSeconds: number;
  readonly severityEscalationMinFamilies: number;
  readonly evidencePreSeconds: number;
  readonly evidencePostSeconds: number;
  readonly signals: Readonly<Record<string, SignalSpec>>;
  readonly disabledSignals: ReadonlySet<string>;
  readonly ruleVersion: string;
}

export interface GammaDict {
  a: string;
  b: string;
  gamma: number;
}

/** Профиль в виде словаря (`profiles.json`, БД `ai_profiles`, `toDict()`). */
export interface ProfileDict {
  id: string;
  version: string;
  name: string;
  created_at: string;
  author: string;
  rule_version: string;
  window_seconds: number;
  decay_tau_seconds: number;
  smoothing_alpha: number;
  min_quality: number;
  confirmation_multiplier: number;
  weights: Record<string, number>;
  technical_weights: Record<string, number>;
  gammas: GammaDict[];
  levels: Record<string, number>;
  evidence_trigger: number;
  incident_merge_gap_seconds: number;
  severity_escalation_min_families: number;
  evidence_pre_seconds: number;
  evidence_post_seconds: number;
  disabled_signals: string[];
}

/** Входной словарь профиля: любые поля могут отсутствовать (берутся значения по умолчанию). */
export type ProfileInput = Partial<ProfileDict>;

export interface SignalSpecDict {
  category?: string;
  saturation_seconds?: number;
  confirmation_seconds?: number;
}

/** Структура `packages/risk-engine/profiles.json`. */
export interface ProfilesDocument {
  rule_version?: string;
  spec_section?: string;
  formula?: string;
  description_ru?: string;
  signals?: Record<string, SignalSpecDict>;
  profiles: Record<string, ProfileInput>;
}

/** Запись каталога `packages/contracts/events.json` (ТЗ §34). */
export interface CatalogEvent {
  type: string;
  signal: string;
  category: string;
  severity: string;
  severity_range?: string[];
  source?: string;
  detector?: string;
  family: string;
  description_ru?: string;
  spec?: string;
}

export interface EventCatalog {
  version: string;
  spec_sections?: string[];
  description?: string;
  severities?: string[];
  sources?: string[];
  families?: Record<string, string[]>;
  events: CatalogEvent[];
}

// ---------------------------------------------------------------- результат

export interface Contribution {
  readonly signal: string;
  readonly s: number;
  readonly q: number;
  readonly w: number;
  readonly contribution: number;
  readonly eventIds: readonly string[];
  readonly confirmed: boolean;
}

export interface ContributionDict {
  signal: string;
  s: number;
  q: number;
  w: number;
  contribution: number;
  event_ids: string[];
}

export function contributionToDict(c: Contribution): ContributionDict {
  return {
    signal: c.signal,
    s: round6(c.s),
    q: round6(c.q),
    w: round6(c.w),
    contribution: round6(c.contribution),
    event_ids: [...c.eventIds],
  };
}

export interface Interaction {
  readonly signalA: string;
  readonly signalB: string;
  readonly gamma: number;
  readonly contribution: number;
}

export interface InteractionDict {
  signals: [string, string];
  gamma: number;
  contribution: number;
}

export function interactionToDict(i: Interaction): InteractionDict {
  return {
    signals: [i.signalA, i.signalB],
    gamma: round6(i.gamma),
    contribution: round6(i.contribution),
  };
}

export interface RiskResultDict {
  at: number;
  score: number;
  raw_score: number;
  level: RiskLevel;
  academic_score: number;
  technical_score: number;
  contributions: ContributionDict[];
  interactions: InteractionDict[];
  technical: ContributionDict[];
  unconfirmed: ContributionDict[];
  profile_version: string;
  rule_version: string;
  evidence_trigger: boolean;
}

export interface RiskResultInit {
  at: number;
  rawScore: number;
  smoothedScore: number;
  level: RiskLevel;
  academicScore: number;
  technicalScore: number;
  contributions: Contribution[];
  interactions: Interaction[];
  technical: Contribution[];
  unconfirmed: Contribution[];
  profileVersion: string;
  ruleVersion: string;
  evidenceTrigger: boolean;
}

/** Мгновенная и сглаженная оценка риска с объяснением (contributing signals). */
export class RiskResult {
  readonly at: number;
  readonly rawScore: number;
  readonly smoothedScore: number;
  readonly level: RiskLevel;
  readonly academicScore: number;
  readonly technicalScore: number;
  /** Подтверждённые academic-сигналы, отсортированы по (-contribution, signal). */
  readonly contributions: readonly Contribution[];
  /** γ-взаимодействия, отсортированы по (-contribution, a, b). */
  readonly interactions: readonly Interaction[];
  /** Технические сигналы (не влияют на academic risk). */
  readonly technical: readonly Contribution[];
  /** Сигналы, не прошедшие temporal confirmation / min_quality (contribution = 0). */
  readonly unconfirmed: readonly Contribution[];
  readonly profileVersion: string;
  readonly ruleVersion: string;
  /** rawScore >= profile.evidenceTrigger — локальное решение о записи evidence (ТЗ §16). */
  readonly evidenceTrigger: boolean;

  constructor(init: RiskResultInit) {
    this.at = init.at;
    this.rawScore = init.rawScore;
    this.smoothedScore = init.smoothedScore;
    this.level = init.level;
    this.academicScore = init.academicScore;
    this.technicalScore = init.technicalScore;
    this.contributions = init.contributions;
    this.interactions = init.interactions;
    this.technical = init.technical;
    this.unconfirmed = init.unconfirmed;
    this.profileVersion = init.profileVersion;
    this.ruleVersion = init.ruleVersion;
    this.evidenceTrigger = init.evidenceTrigger;
  }

  /** Топ-n факторов с положительным вкладом (для UI «contributing signals»). */
  topFactors(n = 5): ContributionDict[] {
    const items = [...this.contributions].sort((x, y) => y.contribution - x.contribution);
    return items
      .slice(0, n)
      .filter((c) => c.contribution > 0)
      .map(contributionToDict);
  }

  toDict(): RiskResultDict {
    return {
      at: this.at,
      score: round6(this.smoothedScore),
      raw_score: round6(this.rawScore),
      level: this.level,
      academic_score: round6(this.academicScore),
      technical_score: round6(this.technicalScore),
      contributions: this.contributions.map(contributionToDict),
      interactions: this.interactions.map(interactionToDict),
      technical: this.technical.map(contributionToDict),
      unconfirmed: this.unconfirmed.map(contributionToDict),
      profile_version: this.profileVersion,
      rule_version: this.ruleVersion,
      evidence_trigger: this.evidenceTrigger,
    };
  }
}

export interface RiskSnapshotDict {
  at: number;
  raw_score: number;
  score: number;
  level: RiskLevel;
  technical_score: number;
  top_factors: ContributionDict[];
}

/** Точка временного ряда (`RiskEngine.timeline`). */
export class RiskSnapshot {
  constructor(
    readonly at: number,
    readonly rawScore: number,
    readonly smoothedScore: number,
    readonly level: RiskLevel,
    readonly technicalScore: number,
    readonly topFactors: readonly ContributionDict[],
  ) {}

  toDict(): RiskSnapshotDict {
    return {
      at: this.at,
      raw_score: round6(this.rawScore),
      score: round6(this.smoothedScore),
      level: this.level,
      technical_score: round6(this.technicalScore),
      top_factors: this.topFactors.map((f) => ({ ...f, event_ids: [...f.event_ids] })),
    };
  }
}

export interface IncidentGroupDict {
  key: string;
  family: string;
  primary_type: string;
  category: IncidentCategory;
  started_at: number;
  ended_at: number;
  severity: Severity;
  base_severity: Severity;
  escalated: boolean;
  event_ids: string[];
  event_types: string[];
  factors: Record<string, number>;
  co_occurring_families: string[];
  max_confidence: number;
  mean_quality: number;
}

export interface IncidentGroupInit {
  key: string;
  family: string;
  primaryType: string;
  category: IncidentCategory;
  startedAt: number;
  endedAt: number;
  severity: Severity;
  baseSeverity: Severity;
  escalated: boolean;
  eventIds: string[];
  eventTypes: string[];
  factors: Record<string, number>;
  coOccurringFamilies: string[];
  maxConfidence: number;
  meanQuality: number;
}

/** Соседние подтверждённые события одной family, объединённые в incident (ТЗ §15, §16). */
export class IncidentGroup {
  readonly key: string;
  readonly family: string;
  readonly primaryType: string;
  readonly category: IncidentCategory;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly severity: Severity;
  readonly baseSeverity: Severity;
  readonly escalated: boolean;
  readonly eventIds: readonly string[];
  readonly eventTypes: readonly string[];
  readonly factors: Readonly<Record<string, number>>;
  readonly coOccurringFamilies: readonly string[];
  readonly maxConfidence: number;
  readonly meanQuality: number;

  constructor(init: IncidentGroupInit) {
    this.key = init.key;
    this.family = init.family;
    this.primaryType = init.primaryType;
    this.category = init.category;
    this.startedAt = init.startedAt;
    this.endedAt = init.endedAt;
    this.severity = init.severity;
    this.baseSeverity = init.baseSeverity;
    this.escalated = init.escalated;
    this.eventIds = init.eventIds;
    this.eventTypes = init.eventTypes;
    this.factors = init.factors;
    this.coOccurringFamilies = init.coOccurringFamilies;
    this.maxConfidence = init.maxConfidence;
    this.meanQuality = init.meanQuality;
  }

  toDict(): IncidentGroupDict {
    return {
      key: this.key,
      family: this.family,
      primary_type: this.primaryType,
      category: this.category,
      started_at: this.startedAt,
      ended_at: this.endedAt,
      severity: this.severity,
      base_severity: this.baseSeverity,
      escalated: this.escalated,
      event_ids: [...this.eventIds],
      event_types: [...this.eventTypes],
      factors: { ...this.factors },
      co_occurring_families: [...this.coOccurringFamilies],
      max_confidence: round6(this.maxConfidence),
      mean_quality: round6(this.meanQuality),
    };
  }
}
