/**
 * Загрузка профилей чувствительности и каталога событий (порт `profiles.py`).
 *
 * Канонические файлы импортируются статически (`resolveJsonModule`), поэтому
 * модуль не зависит от Node API и одинаково работает в браузере/Web Worker
 * и на сервере. Документы deep-frozen: мутация нарушила бы детерминизм.
 */
import eventsJson from '../../contracts/events.json';
import profilesJson from '../profiles.json';
import { compareStrings, dictGet } from './round';
import type {
  CatalogEvent,
  EventCatalog,
  GammaDict,
  GammaEntry,
  ProfileDict,
  ProfileInput,
  ProfileName,
  ProfilesDocument,
  RiskLevel,
  RiskProfile,
  SignalCategory,
  SignalSpec,
  SignalSpecDict,
} from './types';

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

const PROFILES_DOCUMENT: ProfilesDocument = deepFreeze(profilesJson as ProfilesDocument);
const EVENT_CATALOG: EventCatalog = deepFreeze(eventsJson as EventCatalog);

const EVENT_INDEX: ReadonlyMap<string, CatalogEvent> = new Map(
  EVENT_CATALOG.events.map((e) => [e.type, e] as const),
);

/** `packages/risk-engine/profiles.json` (только чтение). */
export function loadProfilesDocument(): ProfilesDocument {
  return PROFILES_DOCUMENT;
}

/** `packages/contracts/events.json` (только чтение). */
export function eventCatalog(): EventCatalog {
  return EVENT_CATALOG;
}

export function signalForEventType(eventType: string): string | null {
  return EVENT_INDEX.get(eventType)?.signal ?? null;
}

export function familyForEventType(eventType: string): string | null {
  return EVENT_INDEX.get(eventType)?.family ?? null;
}

export function categoryForEventType(eventType: string): string {
  return EVENT_INDEX.get(eventType)?.category ?? 'academic';
}

export function defaultSeverityForEventType(eventType: string): string {
  return EVENT_INDEX.get(eventType)?.severity ?? 'medium';
}

/** Версия правил (ТЗ §15, ADR-007) — из `profiles.json`. */
export const RULE_VERSION: string = PROFILES_DOCUMENT.rule_version ?? 'rules-unknown';

// ------------------------------------------------------------ RiskProfile API

/** Ключ пары сигналов в `RiskProfile.gammas` (пара хранится отсортированной). */
export function gammaKey(a: string, b: string): string {
  return compareStrings(a, b) <= 0 ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

export function levelFor(profile: RiskProfile, score: number): RiskLevel {
  if (score >= (dictGet(profile.levels, 'high') ?? 0.65)) {
    return 'high';
  }
  if (score >= (dictGet(profile.levels, 'medium') ?? 0.35)) {
    return 'medium';
  }
  return 'low';
}

export function weight(profile: RiskProfile, signal: string): number {
  if (profile.disabledSignals.has(signal)) {
    return 0.0;
  }
  return dictGet(profile.weights, signal) ?? 0.0;
}

export function technicalWeight(profile: RiskProfile, signal: string): number {
  return dictGet(profile.technicalWeights, signal) ?? 0.0;
}

export function signalSpec(profile: RiskProfile, signal: string): SignalSpec {
  return (
    dictGet(profile.signals, signal) ?? {
      name: signal,
      category: 'academic',
      saturationSeconds: 10.0,
      confirmationSeconds: 0.0,
    }
  );
}

/** Пары γ в порядке `sorted(gammas.items())` Python — лексикографически по (a, b). */
export function sortedGammas(profile: RiskProfile): GammaEntry[] {
  return [...profile.gammas.values()].sort(
    (x, y) => compareStrings(x.a, y.a) || compareStrings(x.b, y.b),
  );
}

export function toDict(profile: RiskProfile): ProfileDict {
  return {
    id: profile.id,
    version: profile.version,
    name: profile.name,
    created_at: profile.createdAt,
    author: profile.author,
    rule_version: profile.ruleVersion,
    window_seconds: profile.windowSeconds,
    decay_tau_seconds: profile.decayTauSeconds,
    smoothing_alpha: profile.smoothingAlpha,
    min_quality: profile.minQuality,
    confirmation_multiplier: profile.confirmationMultiplier,
    weights: { ...profile.weights },
    technical_weights: { ...profile.technicalWeights },
    gammas: [...profile.gammas.values()].map((g): GammaDict => ({ a: g.a, b: g.b, gamma: g.gamma })),
    levels: { ...profile.levels },
    evidence_trigger: profile.evidenceTrigger,
    incident_merge_gap_seconds: profile.incidentMergeGapSeconds,
    severity_escalation_min_families: profile.severityEscalationMinFamilies,
    evidence_pre_seconds: profile.evidencePreSeconds,
    evidence_post_seconds: profile.evidencePostSeconds,
    disabled_signals: [...profile.disabledSignals].sort(compareStrings),
  };
}

// ------------------------------------------------------------ построение

/** Аналог Python `float(v)`: принимает число или числовую строку; null/undefined → fallback. */
export function toFloat(value: unknown, fallback: number): number {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value === 'number') {
    return value;
  }
  const text = typeof value === 'string' ? value.trim() : '';
  const n = text === '' ? NaN : Number(text);
  if (Number.isNaN(n)) {
    throw new TypeError(`Ожидалось число, получено ${JSON.stringify(value)}`);
  }
  return n;
}

function toInt(value: unknown, fallback: number): number {
  return Math.trunc(toFloat(value, fallback));
}

function toStr(value: unknown, fallback: string): string {
  return value === undefined || value === null ? fallback : String(value);
}

function numberRecord(source: Readonly<Record<string, unknown>> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(source ?? {})) {
    out[k] = toFloat(v, 0.0);
  }
  return out;
}

function signalSpecFromDict(name: string, spec: SignalSpecDict): SignalSpec {
  return {
    name,
    category: (spec.category ?? 'academic') as SignalCategory,
    saturationSeconds: toFloat(spec.saturation_seconds, 10),
    confirmationSeconds: toFloat(spec.confirmation_seconds, 0),
  };
}

function signalsFromDoc(doc: ProfilesDocument): Record<string, SignalSpec> {
  const out: Record<string, SignalSpec> = {};
  for (const [name, spec] of Object.entries(doc.signals ?? {})) {
    out[name] = signalSpecFromDict(name, spec);
  }
  return out;
}

export interface ProfileOptions {
  /** Переопределение спецификаций сигналов (по умолчанию — из `profiles.json`). */
  signals?: Readonly<Record<string, SignalSpec>>;
  /** Отключённые сигналы (accommodations, ТЗ §27); пустой набор игнорируется, как в Python. */
  disabledSignals?: Iterable<string>;
}

/** Собирает профиль из словаря (в т.ч. Custom-профиль из БД `ai_profiles`). */
export function profileFromDict(data: ProfileInput, options: ProfileOptions = {}): RiskProfile {
  const doc = loadProfilesDocument();
  const baseSignals = options.signals ?? signalsFromDoc(doc);
  const gammas = new Map<string, GammaEntry>();
  for (const g of data.gammas ?? []) {
    const pair = [String(g.a), String(g.b)].sort(compareStrings);
    const a = pair[0] as string;
    const b = pair[1] as string;
    gammas.set(gammaKey(a, b), { a, b, gamma: toFloat(g.gamma, 0.0) });
  }
  const explicitDisabled = options.disabledSignals === undefined ? [] : [...options.disabledSignals];
  const disabled = explicitDisabled.length > 0 ? explicitDisabled : (data.disabled_signals ?? []);
  return {
    id: toStr(data.id, 'custom'),
    version: toStr(data.version, 'custom-0'),
    name: toStr(data.name, 'Custom'),
    createdAt: toStr(data.created_at, ''),
    author: toStr(data.author, ''),
    windowSeconds: toFloat(data.window_seconds, 120),
    decayTauSeconds: toFloat(data.decay_tau_seconds, 30),
    smoothingAlpha: toFloat(data.smoothing_alpha, 0.3),
    minQuality: toFloat(data.min_quality, 0.3),
    confirmationMultiplier: toFloat(data.confirmation_multiplier, 1.0),
    weights: numberRecord(data.weights),
    technicalWeights: numberRecord(data.technical_weights),
    gammas,
    levels: numberRecord(data.levels ?? { medium: 0.35, high: 0.65 }),
    evidenceTrigger: toFloat(data.evidence_trigger, 0.3),
    incidentMergeGapSeconds: toFloat(data.incident_merge_gap_seconds, 20),
    severityEscalationMinFamilies: toInt(data.severity_escalation_min_families, 2),
    evidencePreSeconds: toFloat(data.evidence_pre_seconds, 8),
    evidencePostSeconds: toFloat(data.evidence_post_seconds, 8),
    signals: baseSignals,
    disabledSignals: new Set(disabled.map(String)),
    ruleVersion: toStr(doc.rule_version, RULE_VERSION),
  };
}

/** Профили Low / Balanced / Strict; Custom = копия Balanced, редактируется через `profileFromDict`. */
export function loadProfile(
  name: ProfileName = 'balanced',
  options: Pick<ProfileOptions, 'disabledSignals'> = {},
): RiskProfile {
  const doc = loadProfilesDocument();
  let key: string = name.toLowerCase();
  if (key === 'custom') {
    key = 'balanced';
  }
  const data = dictGet(doc.profiles, key);
  if (data === undefined) {
    throw new RangeError(`Неизвестный профиль риска: ${name}`);
  }
  return profileFromDict(data, options);
}
