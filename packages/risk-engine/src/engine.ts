/**
 * Ядро Risk Engine (ТЗ §15) — точный порт `risk_engine/engine.py`.
 *
 * Тот же алгоритм работает локально в браузере (решение о записи evidence)
 * и на сервере (session risk); эквивалентность фиксируется `vectors.json`.
 *
 * R(t) = clip( Σ w_i·s_i(t)·q_i(t) + Σ γ_ij·s_i(t)·s_j(t), 0, 1 )
 */
import {
  categoryForEventType,
  defaultSeverityForEventType,
  familyForEventType,
  gammaKey,
  levelFor,
  signalForEventType,
  signalSpec,
  sortedGammas,
  technicalWeight,
  weight,
} from './profiles';
import { compareStrings } from './round';
import type {
  Contribution,
  IncidentCategory,
  Interaction,
  RiskEvent,
  RiskEventDict,
  RiskProfile,
  Severity,
} from './types';
import { IncidentGroup, RiskResult, RiskSnapshot } from './types';

export const SEVERITY_ORDER: Readonly<Record<Severity, number>> = { low: 0, medium: 1, high: 2 };
export const SEVERITY_BY_ORDER: readonly Severity[] = ['low', 'medium', 'high'];

export function clip01(x: number): number {
  return x < 0 ? 0.0 : x > 1 ? 1.0 : x;
}

export function isSeverity(value: unknown): value is Severity {
  return value === 'low' || value === 'medium' || value === 'high';
}

function severityOrder(severity: string): number {
  if (!isSeverity(severity)) {
    throw new RangeError(`Неизвестная severity: ${severity}`);
  }
  return SEVERITY_ORDER[severity];
}

function severityByOrder(order: number): Severity {
  const severity = SEVERITY_BY_ORDER[order];
  if (severity === undefined) {
    throw new RangeError(`Недопустимый уровень severity: ${order}`);
  }
  return severity;
}

// ------------------------------------------------------------ свойства события

export function eventSignal(e: RiskEvent): string | null {
  return signalForEventType(e.eventType);
}

export function eventCategory(e: RiskEvent): string {
  return categoryForEventType(e.eventType);
}

export function eventFamily(e: RiskEvent): string | null {
  return familyForEventType(e.eventType);
}

/** Явная severity события либо значение по умолчанию из каталога. */
export function effectiveSeverity(e: RiskEvent): string {
  return e.severity ? e.severity : defaultSeverityForEventType(e.eventType);
}

/** `endedAt`, либо `t`, если событие ещё продолжается. */
export function endOr(e: RiskEvent, t: number): number {
  return e.endedAt === null ? t : e.endedAt;
}

// ------------------------------------------------------------ внутренние типы

interface SignalState {
  s: number;
  q: number;
  score: number;
  eventIds: string[];
}

interface OpenGroup {
  family: string;
  startedAt: number;
  endedAt: number;
  events: RiskEvent[];
}

function sortedEntries(states: Map<string, SignalState>): [string, SignalState][] {
  return [...states.entries()].sort((x, y) => compareStrings(x[0], y[0]));
}

function newContribution(
  signal: string,
  st: SignalState,
  w: number,
  contribution: number,
  confirmed: boolean,
): Contribution {
  return {
    signal,
    s: st.s,
    q: st.q,
    w,
    contribution,
    eventIds: [...st.eventIds].sort(compareStrings),
    confirmed,
  };
}

/** Python `max(factors.items(), key=(severity order, count, type))`. */
function compareFactor(x: [string, number], y: [string, number]): number {
  return (
    severityOrder(defaultSeverityForEventType(x[0])) - severityOrder(defaultSeverityForEventType(y[0])) ||
    x[1] - y[1] ||
    compareStrings(x[0], y[0])
  );
}

function numberField(value: number | string, field: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (Number.isNaN(n)) {
    throw new TypeError(`Поле ${field}: ожидалось число, получено ${JSON.stringify(value)}`);
  }
  return n;
}

function optionalNumber(value: number | string | null | undefined, field: string, fallback: number): number {
  return value === undefined || value === null ? fallback : numberField(value, field);
}

/** Вычисляет мгновенный и сглаженный риск с объяснением. */
export class RiskEngine {
  constructor(readonly profile: RiskProfile) {}

  // ---------------------------------------------------------------- signals

  /** (s, q, confirmed) одного события в момент t. */
  private eventValue(
    e: RiskEvent,
    t: number,
    specSaturation: number,
    confirmation: number,
  ): [number, number, boolean] {
    const p = this.profile;
    if (e.startedAt > t) {
      return [0.0, 0.0, false];
    }
    const end = Math.min(endOr(e, t), t);
    if (end < t - p.windowSeconds) {
      return [0.0, 0.0, false];
    }
    const duration = Math.max(0.0, end - e.startedAt);
    let confirmed = duration + 1e-9 >= confirmation * p.confirmationMultiplier;
    if (e.quality < p.minQuality) {
      // плохое качество не подтверждает событие (ТЗ §12, §15)
      confirmed = false;
    }
    const durFactor = specSaturation <= 0 ? 1.0 : Math.min(1.0, duration / specSaturation);
    const presence = t <= end + 1e-9 ? 1.0 : Math.exp(-(t - end) / p.decayTauSeconds);
    const s = clip01(presence * durFactor);
    const q = clip01(e.confidence) * clip01(e.quality);
    return [s, q, confirmed];
  }

  private signalStates(
    events: readonly RiskEvent[],
    t: number,
  ): [Map<string, SignalState>, Map<string, SignalState>, Map<string, SignalState>] {
    const academic = new Map<string, SignalState>();
    const technical = new Map<string, SignalState>();
    const unconfirmed = new Map<string, SignalState>();
    for (const e of events) {
      const sig = eventSignal(e);
      if (sig === null) {
        continue;
      }
      const spec = signalSpec(this.profile, sig);
      const [s, q, confirmed] = this.eventValue(e, t, spec.saturationSeconds, spec.confirmationSeconds);
      if (s <= 0) {
        continue;
      }
      let target = spec.category === 'technical' ? technical : academic;
      if (!confirmed) {
        target = unconfirmed;
      }
      let st = target.get(sig);
      if (st === undefined) {
        st = { s: 0.0, q: 0.0, score: 0.0, eventIds: [] };
        target.set(sig, st);
      }
      const score = s * q;
      // доминирующее событие сигнала: больший s·q, при равенстве — больший s
      if (score > st.score || (score === st.score && s > st.s)) {
        st.score = score;
        st.s = s;
        st.q = q;
      }
      st.eventIds.push(e.id);
    }
    return [academic, technical, unconfirmed];
  }

  // --------------------------------------------------------------- evaluate

  evaluate(events: Iterable<RiskEvent>, at: number, previousSmoothed: number | null = null): RiskResult {
    const p = this.profile;
    const list = Array.from(events);
    const [academic, technical, unconfirmed] = this.signalStates(list, at);

    const contributions: Contribution[] = [];
    let linear = 0.0;
    for (const [sig, st] of sortedEntries(academic)) {
      const w = weight(p, sig);
      const c = w * st.s * st.q;
      linear += c;
      contributions.push(newContribution(sig, st, w, c, true));
    }

    const interactions: Interaction[] = [];
    for (const { a, b, gamma } of sortedGammas(p)) {
      const sa = academic.get(a);
      const sb = academic.get(b);
      if (sa !== undefined && sb !== undefined && !p.disabledSignals.has(a) && !p.disabledSignals.has(b)) {
        const c = gamma * sa.s * sb.s;
        if (c > 0) {
          linear += c;
          interactions.push({ signalA: a, signalB: b, gamma, contribution: c });
        }
      }
    }

    const raw = clip01(linear);
    const techContribs: Contribution[] = [];
    let techLinear = 0.0;
    for (const [sig, st] of sortedEntries(technical)) {
      const w = technicalWeight(p, sig);
      const c = w * st.s * st.q;
      techLinear += c;
      techContribs.push(newContribution(sig, st, w, c, true));
    }
    const technicalScore = clip01(techLinear);

    const unconf = sortedEntries(unconfirmed).map(([sig, st]) =>
      newContribution(sig, st, weight(p, sig), 0.0, false),
    );

    let smoothed: number;
    if (previousSmoothed === null) {
      smoothed = raw;
    } else {
      smoothed = p.smoothingAlpha * raw + (1.0 - p.smoothingAlpha) * previousSmoothed;
    }
    smoothed = clip01(smoothed);
    contributions.sort((x, y) => y.contribution - x.contribution || compareStrings(x.signal, y.signal));
    interactions.sort(
      (x, y) =>
        y.contribution - x.contribution ||
        compareStrings(x.signalA, y.signalA) ||
        compareStrings(x.signalB, y.signalB),
    );
    return new RiskResult({
      at,
      rawScore: raw,
      smoothedScore: smoothed,
      level: levelFor(p, smoothed),
      academicScore: raw,
      technicalScore,
      contributions,
      interactions,
      technical: techContribs,
      unconfirmed: unconf,
      profileVersion: p.version,
      ruleVersion: p.ruleVersion,
      evidenceTrigger: raw >= p.evidenceTrigger,
    });
  }

  // --------------------------------------------------------------- timeline

  /** Последовательность сглаженных значений (rolling window + EMA). */
  timeline(events: Iterable<RiskEvent>, start: number, end: number, step = 5.0): RiskSnapshot[] {
    const list = Array.from(events);
    const out: RiskSnapshot[] = [];
    let prev: number | null = null;
    let t = start;
    let n = 0;
    while (t <= end + 1e-9) {
      const r = this.evaluate(list, t, prev);
      prev = r.smoothedScore;
      out.push(new RiskSnapshot(t, r.rawScore, r.smoothedScore, r.level, r.technicalScore, r.topFactors(3)));
      n += 1;
      t = start + n * step;
    }
    return out;
  }

  // -------------------------------------------------------------- incidents

  /**
   * Группирует близкие подтверждённые события одной family в инциденты и
   * эскалирует severity при сочетании независимых сигналов (ТЗ §15).
   */
  groupIncidents(events: Iterable<RiskEvent>, now: number | null = null): IncidentGroup[] {
    const p = this.profile;
    const evs = Array.from(events)
      .filter((e) => eventSignal(e) !== null)
      .sort((x, y) => x.startedAt - y.startedAt || compareStrings(x.id, y.id));
    if (evs.length === 0) {
      return [];
    }
    const tNow = now !== null ? now : Math.max(...evs.map((e) => endOr(e, e.startedAt)));
    const groups: OpenGroup[] = [];
    const openByFamily = new Map<string, OpenGroup>();
    for (const e of evs) {
      const signal = eventSignal(e);
      const fam = eventFamily(e) || signal || 'unknown';
      const spec = signalSpec(p, signal ?? '');
      const end = endOr(e, tNow);
      const duration = Math.max(0.0, end - e.startedAt);
      let confirmed = duration + 1e-9 >= spec.confirmationSeconds * p.confirmationMultiplier;
      if (e.quality < p.minQuality) {
        confirmed = false;
      }
      if (!confirmed) {
        continue; // неподтверждённые события не создают инцидент (ТЗ §13)
      }
      const g = openByFamily.get(fam);
      if (g !== undefined && e.startedAt - g.endedAt <= p.incidentMergeGapSeconds) {
        g.events.push(e);
        g.endedAt = Math.max(g.endedAt, end);
      } else {
        const created: OpenGroup = { family: fam, startedAt: e.startedAt, endedAt: end, events: [e] };
        groups.push(created);
        openByFamily.set(fam, created);
      }
    }

    const result: IncidentGroup[] = [];
    groups.forEach((g, idx) => {
      const evsG = g.events;
      const category: IncidentCategory = evsG.every((ev) => eventCategory(ev) === 'technical')
        ? 'technical'
        : 'academic';
      const baseOrder = Math.max(...evsG.map((ev) => severityOrder(effectiveSeverity(ev))));
      const factors = new Map<string, number>();
      for (const ev of evsG) {
        factors.set(ev.eventType, (factors.get(ev.eventType) ?? 0) + 1);
      }
      let primary: [string, number] | undefined;
      for (const entry of factors) {
        if (primary === undefined || compareFactor(entry, primary) > 0) {
          primary = entry;
        }
      }
      if (primary === undefined) {
        throw new Error('Инцидент без событий');
      }
      // независимые academic families, пересекающиеся по времени (± merge gap)
      const co = new Set<string>();
      if (category === 'academic') {
        const lo = g.startedAt - p.incidentMergeGapSeconds;
        const hi = g.endedAt + p.incidentMergeGapSeconds;
        for (const other of groups) {
          if (other === g) {
            continue;
          }
          if (other.events.some((ev) => eventCategory(ev) !== 'academic')) {
            continue;
          }
          if (other.endedAt >= lo && other.startedAt <= hi) {
            co.add(other.family);
          }
        }
      }
      let escalated = false;
      let order = baseOrder;
      if (category === 'academic' && co.size + 1 >= p.severityEscalationMinFamilies && order < 2) {
        const ownSignals = new Set<string>();
        for (const ev of evsG) {
          const sig = eventSignal(ev);
          if (sig) {
            ownSignals.add(sig);
          }
        }
        const otherSignals = new Set<string>();
        for (const other of groups) {
          if (!co.has(other.family)) {
            continue;
          }
          for (const ev of other.events) {
            const sig = eventSignal(ev);
            if (sig) {
              otherSignals.add(sig);
            }
          }
        }
        let pairOk = false;
        for (const a of ownSignals) {
          for (const b of otherSignals) {
            if (p.gammas.has(gammaKey(a, b))) {
              pairOk = true;
            }
          }
        }
        if (pairOk) {
          order += 1; // комбинация независимых сигналов повышает severity на уровень
          escalated = true;
        }
      }
      let qualitySum = 0.0;
      for (const ev of evsG) {
        qualitySum += ev.quality;
      }
      result.push(
        new IncidentGroup({
          key: `${g.family}:${idx}`,
          family: g.family,
          primaryType: primary[0],
          category,
          startedAt: g.startedAt,
          endedAt: g.endedAt,
          severity: severityByOrder(order),
          baseSeverity: severityByOrder(baseOrder),
          escalated,
          eventIds: evsG.map((ev) => ev.id),
          eventTypes: evsG.map((ev) => ev.eventType),
          factors: Object.fromEntries(factors),
          coOccurringFamilies: [...co].sort(compareStrings),
          maxConfidence: Math.max(...evsG.map((ev) => ev.confidence)),
          meanQuality: qualitySum / evsG.length,
        }),
      );
    });
    return result;
  }

  // ---------------------------------------------------------------- helpers

  /** Строки API/БД (snake_case) → события; `quality_score` принимается как синоним `quality`. */
  static eventsFromDicts(rows: Iterable<RiskEventDict>): RiskEvent[] {
    const out: RiskEvent[] = [];
    for (const r of rows) {
      const severity = r.severity ?? null;
      if (severity !== null && severity !== '' && !isSeverity(severity)) {
        throw new RangeError(`Неизвестная severity события ${String(r.id)}: ${severity}`);
      }
      out.push({
        id: String(r.id),
        eventType: String(r.event_type),
        startedAt: numberField(r.started_at, 'started_at'),
        endedAt: r.ended_at === undefined || r.ended_at === null ? null : numberField(r.ended_at, 'ended_at'),
        confidence: optionalNumber(r.confidence, 'confidence', 1.0),
        quality: optionalNumber(r.quality ?? r.quality_score, 'quality', 1.0),
        severity: severity === '' ? null : severity,
        source: r.source === undefined || r.source === null ? 'client_ai' : String(r.source),
      });
    }
    return out;
  }
}
