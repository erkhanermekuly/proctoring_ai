/**
 * Локальный risk score (ТЗ §15, двухуровневая схема): обёртка над @proctoring/risk-engine.
 * Окно событий (открытые эпизоды + завершённые в пределах window_seconds), evaluate раз в 1 с,
 * триггер evidence (ТЗ §16): rawScore ≥ profile.evidenceTrigger ИЛИ подтверждённое high-событие
 * ИЛИ явный requestEvidence(reason).
 */
import type { ContributionDict, RiskEvent, RiskProfile, RiskLevel } from '@proctoring/risk-engine';
import { RiskEngine, loadProfile, profileFromDict } from '@proctoring/risk-engine';
import type { Severity } from '@proctoring/contracts';
import type { DetectorEmission } from '../detectors/types';

export interface LocalRiskResult {
  score: number;
  level: RiskLevel;
  rawScore: number;
  technicalScore: number;
  evidenceTrigger: boolean;
  /** Причины триггера: risk_threshold | high:<EVENT_TYPE> | manual:<reason>. */
  triggerReasons: string[];
  topFactors: ContributionDict[];
  profileVersion: string;
  ruleVersion: string;
  at: number;
}

export interface TrackedEmission {
  emission: DetectorEmission;
  clientEventId: string;
  severity: Severity;
}

interface Tracked {
  event: RiskEvent;
  clientEventIds: string[];
}

/** Профиль из произвольного объекта API/БД: полный dict, {config: dict}, {kind|id: 'balanced'} или пусто → Balanced. */
export function resolveRiskProfile(input: unknown, disabledSignals?: Iterable<string>): RiskProfile {
  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const nested = obj.config && typeof obj.config === 'object' ? (obj.config as Record<string, unknown>) : null;
  const src = nested && nested.weights ? nested : obj;
  if (src.weights && typeof src.weights === 'object') {
    return profileFromDict({ ...(nested ? { id: String(obj.kind ?? obj.id ?? 'custom'), version: String(obj.version ?? 'custom-0') } : {}), ...(src as object) }, { disabledSignals });
  }
  const name = String(obj.kind ?? obj.id ?? obj.name ?? 'balanced').toLowerCase();
  const known = name === 'low' || name === 'balanced' || name === 'strict' || name === 'custom' ? name : 'balanced';
  return loadProfile(known, { disabledSignals });
}

export class LocalRiskTracker {
  private engine: RiskEngine;
  private readonly tracked = new Map<string, Tracked>();
  private prev: number | null = null;
  private pendingReasons: string[] = [];
  private pendingEventIds = new Set<string>();
  private last: LocalRiskResult | null = null;

  constructor(profile: RiskProfile) {
    this.engine = new RiskEngine(profile);
  }

  get profile(): RiskProfile {
    return this.engine.profile;
  }

  get lastResult(): LocalRiskResult | null {
    return this.last;
  }

  get eventCount(): number {
    return this.tracked.size;
  }

  setProfile(profile: RiskProfile): void {
    this.engine = new RiskEngine(profile);
  }

  /** Учитывает эмиссию детектора: open — событие продолжается (ended_at = null); segment/close — обновление; instant — точечное. */
  track(item: TrackedEmission): void {
    const { emission, clientEventId, severity } = item;
    const key = emission.episodeId || clientEventId;
    const existing = this.tracked.get(key);
    const startedAt = existing ? existing.event.startedAt : emission.startedAtMs / 1000;
    const endedAt = emission.phase === 'open' || emission.phase === 'segment' ? null : (emission.endedAtMs ?? emission.startedAtMs) / 1000;
    const confidence = existing ? (existing.event.confidence + emission.confidence) / 2 : emission.confidence;
    const event: RiskEvent = { id: key, eventType: emission.eventType, startedAt, endedAt, confidence, quality: emission.quality, severity, source: 'client_ai' };
    const ids = existing ? existing.clientEventIds : [];
    if (!ids.includes(clientEventId)) ids.push(clientEventId);
    this.tracked.set(key, { event, clientEventIds: ids });
    if (severity === 'high' && (emission.phase === 'open' || emission.phase === 'instant' || (emission.phase === 'close' && !existing))) {
      this.pendingReasons.push(`high:${emission.eventType}`);
      this.pendingEventIds.add(clientEventId);
    }
  }

  requestEvidence(reason: string, clientEventIds: readonly string[] = []): void {
    this.pendingReasons.push(`manual:${reason}`);
    for (const id of clientEventIds) this.pendingEventIds.add(id);
  }

  /** Идентификаторы событий, относящихся к последнему триггеру (для привязки к клипу). */
  eventIdsInWindow(): string[] {
    const out = new Set<string>();
    for (const t of this.tracked.values()) for (const id of t.clientEventIds) out.add(id);
    return [...out];
  }

  evaluate(nowMs: number): LocalRiskResult {
    const at = nowMs / 1000;
    this.prune(at);
    const events = [...this.tracked.values()].map((t) => t.event);
    const r = this.engine.evaluate(events, at, this.prev);
    this.prev = r.smoothedScore;
    const reasons = [...this.pendingReasons];
    if (r.evidenceTrigger) reasons.unshift('risk_threshold');
    this.pendingReasons = [];
    const ids = [...this.pendingEventIds];
    this.pendingEventIds.clear();
    const result: LocalRiskResult = {
      score: r.smoothedScore,
      level: r.level,
      rawScore: r.rawScore,
      technicalScore: r.technicalScore,
      evidenceTrigger: reasons.length > 0,
      triggerReasons: reasons,
      topFactors: r.topFactors(5),
      profileVersion: r.profileVersion,
      ruleVersion: r.ruleVersion,
      at,
    };
    this.lastTriggerIds = ids;
    this.last = result;
    return result;
  }

  private lastTriggerIds: string[] = [];

  /** client_event_id событий, вызвавших последний триггер (high/manual). */
  get lastTriggerEventIds(): string[] {
    return this.lastTriggerIds;
  }

  private prune(at: number): void {
    const horizon = at - this.engine.profile.windowSeconds - 5;
    for (const [key, t] of this.tracked) {
      if (t.event.endedAt !== null && t.event.endedAt < horizon) this.tracked.delete(key);
    }
  }

  reset(): void {
    this.tracked.clear();
    this.prev = null;
    this.pendingReasons = [];
    this.pendingEventIds.clear();
  }
}
