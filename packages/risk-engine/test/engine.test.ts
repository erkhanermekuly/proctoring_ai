/**
 * Порт логических тестов `python/tests/test_engine.py` (ТЗ §15, §29 Unit: Risk Engine)
 * плюс проверки утилит TS-порта.
 */
import { describe, expect, it } from 'vitest';

import {
  RiskEngine,
  clip01,
  createRiskEvent,
  loadProfile,
  profileFromDict,
  round6,
  toDict,
} from '../src/index';
import type { RiskEvent, Severity } from '../src/index';

function ev(
  id: string,
  type: string,
  start: number,
  end: number | null = null,
  conf = 0.9,
  quality = 0.9,
  severity: Severity | null = null,
): RiskEvent {
  return createRiskEvent({ id, eventType: type, startedAt: start, endedAt: end, confidence: conf, quality, severity });
}

const engine = new RiskEngine(loadProfile('balanced'));

describe('RiskEngine.evaluate', () => {
  it('phone по одному кадру не подтверждается (ТЗ §13)', () => {
    const r = engine.evaluate([ev('e1', 'PHONE_DETECTED', 100.0, 100.2)], 100.2);
    expect(r.rawScore).toBe(0.0);
    expect(r.unconfirmed.map((c) => c.signal)).toEqual(['phone']);
    expect(r.unconfirmed[0]!.confirmed).toBe(false);
    expect(r.unconfirmed[0]!.contribution).toBe(0.0);
    expect(r.evidenceTrigger).toBe(false);
  });

  it('подтверждённый phone даёт w·s·q', () => {
    const r = engine.evaluate([ev('e1', 'PHONE_DETECTED', 100.0, 103.0, 0.9, 1.0)], 103.0);
    expect(r.rawScore).toBeCloseTo(0.7 * 1.0 * 0.9, 9);
    expect(r.contributions[0]!.signal).toBe('phone');
    expect(r.evidenceTrigger).toBe(true);
    expect(r.level).toBe('medium');
    expect(r.academicScore).toBe(r.rawScore);
    expect(r.profileVersion).toBe('balanced-1.0.0');
  });

  it('низкое качество снижает confidence, а не повышает риск (ТЗ §15)', () => {
    const good = engine.evaluate([ev('e1', 'PHONE_DETECTED', 100.0, 103.0, 0.9, 0.9)], 103.0);
    const bad = engine.evaluate([ev('e1', 'PHONE_DETECTED', 100.0, 103.0, 0.9, 0.5)], 103.0);
    const veryBad = engine.evaluate([ev('e1', 'PHONE_DETECTED', 100.0, 103.0, 0.9, 0.1)], 103.0);
    expect(good.rawScore).toBeGreaterThan(bad.rawScore);
    expect(bad.rawScore).toBeGreaterThan(veryBad.rawScore);
    expect(veryBad.rawScore).toBe(0.0);
    expect(veryBad.unconfirmed.map((c) => c.signal)).toEqual(['phone']);
  });

  it('комбинация независимых сигналов добавляет γ-взаимодействие', () => {
    const events = [
      ev('p', 'PHONE_DETECTED', 100.0, 103.0, 1.0, 1.0),
      ev('h', 'HEAD_AWAY', 95.0, 110.0, 1.0, 1.0),
    ];
    const r = engine.evaluate(events, 110.0);
    const phoneS = Math.exp(-7 / 30);
    expect(r.contributions[0]!.signal).toBe('phone');
    expect(r.contributions[0]!.s).toBeCloseTo(phoneS, 12);
    expect(r.interactions.some((i) => i.signalA === 'head_away' && i.signalB === 'phone')).toBe(true);
    const expected = 0.7 * r.contributions[0]!.s + 0.2 * 1.0 + 0.2 * r.contributions[0]!.s * 1.0;
    expect(r.rawScore).toBeCloseTo(expected, 9);
  });

  it('технические события не повышают academic risk', () => {
    const r = engine.evaluate([ev('c', 'CAMERA_LOST', 100.0, null), ev('n', 'NETWORK_LOST', 100.0, null)], 130.0);
    expect(r.rawScore).toBe(0.0);
    expect(r.technicalScore).toBeGreaterThan(0.0);
    expect(new Set(r.technical.map((c) => c.signal))).toEqual(new Set(['camera_lost', 'network_lost']));
    expect(r.contributions).toEqual([]);
  });

  it('оценка ограничена [0, 1] и не является простой суммой', () => {
    const events = [
      ev('a', 'PHONE_DETECTED', 100.0, 105.0, 1.0, 1.0),
      ev('b', 'MULTIPLE_FACES', 100.0, 105.0, 1.0, 1.0),
      ev('c', 'IDENTITY_MISMATCH', 100.0, 105.0, 1.0, 1.0),
      ev('d', 'TAB_HIDDEN', 90.0, 105.0, 1.0, 1.0),
    ];
    const r = engine.evaluate(events, 105.0);
    expect(r.rawScore).toBe(1.0);
    expect(r.contributions.reduce((acc, c) => acc + c.contribution, 0)).toBeGreaterThan(1.0);
  });

  it('затухание после окончания события и выход из окна', () => {
    const events = [ev('p', 'PHONE_DETECTED', 100.0, 103.0, 1.0, 1.0)];
    const now = engine.evaluate(events, 103.0).rawScore;
    const later = engine.evaluate(events, 133.0).rawScore;
    const gone = engine.evaluate(events, 300.0).rawScore;
    expect(now).toBeGreaterThan(later);
    expect(later).toBeGreaterThan(0);
    expect(gone).toBe(0.0); // вне rolling window
  });

  it('событие из будущего не учитывается', () => {
    const r = engine.evaluate([ev('p', 'PHONE_DETECTED', 100.0, 103.0, 1.0, 1.0)], 99.0);
    expect(r.rawScore).toBe(0.0);
    expect(r.contributions).toEqual([]);
    expect(r.unconfirmed).toEqual([]);
  });

  it('доминирующее событие сигнала — с максимальным s·q; event_ids отсортированы', () => {
    const events = [
      ev('z', 'PHONE_DETECTED', 100.0, 103.0, 0.5, 1.0),
      ev('a', 'PHONE_DETECTED', 100.0, 103.0, 0.9, 1.0),
    ];
    const r = engine.evaluate(events, 103.0);
    expect(r.contributions).toHaveLength(1);
    expect(r.contributions[0]!.q).toBeCloseTo(0.9, 12);
    expect(r.contributions[0]!.eventIds).toEqual(['a', 'z']);
  });

  it('EMA-сглаживание: previousSmoothed', () => {
    const events = [ev('p', 'PHONE_DETECTED', 100.0, 120.0, 1.0, 1.0)];
    const r = engine.evaluate(events, 105.0, 0.0);
    expect(r.rawScore).toBeCloseTo(0.7, 12);
    expect(r.smoothedScore).toBeCloseTo(0.3 * 0.7, 12);
    expect(r.level).toBe('low');
  });
});

describe('RiskEngine.timeline', () => {
  it('сглаживание — монотонный подъём, не выше сырого пика', () => {
    const events = [ev('p', 'PHONE_DETECTED', 100.0, 120.0, 1.0, 1.0)];
    const tl = engine.timeline(events, 95.0, 125.0, 5.0);
    expect(tl).toHaveLength(7);
    const scores = tl.map((s) => s.smoothedScore);
    expect(scores[0]).toBe(0.0);
    for (let i = 2; i <= 4; i += 1) {
      expect(scores[i]!).toBeGreaterThanOrEqual(scores[i - 1]!);
    }
    const raw = tl.map((s) => s.rawScore);
    expect(Math.max(...scores) < Math.max(...raw) || Math.max(...raw) === 0).toBe(true);
    expect(tl[3]!.topFactors[0]!.signal).toBe('phone');
  });
});

describe('профили', () => {
  it('Low < Balanced < Strict', () => {
    const events = [ev('p', 'PHONE_DETECTED', 100.0, 103.0, 0.9, 0.9), ev('h', 'HEAD_AWAY', 100.0, 110.0, 0.9, 0.9)];
    const low = new RiskEngine(loadProfile('low')).evaluate(events, 110.0).rawScore;
    const bal = new RiskEngine(loadProfile('balanced')).evaluate(events, 110.0).rawScore;
    const strict = new RiskEngine(loadProfile('strict')).evaluate(events, 110.0).rawScore;
    expect(low).toBeLessThan(bal);
    expect(bal).toBeLessThan(strict);
  });

  it('Custom-профиль и отключённые сигналы (accommodations, ТЗ §27)', () => {
    const base = toDict(loadProfile('balanced'));
    const p = profileFromDict({
      ...base,
      id: 'custom',
      version: 'custom-7',
      author: 'admin',
      disabled_signals: ['gaze_away', 'head_away'],
    });
    const r = new RiskEngine(p).evaluate(
      [ev('h', 'HEAD_AWAY', 100.0, 120.0, 1.0, 1.0), ev('g', 'GAZE_AWAY', 100.0, 120.0, 1.0, 1.0)],
      120.0,
    );
    expect(r.rawScore).toBe(0.0);
    expect(r.interactions).toEqual([]); // gaze_away+head_away есть в gammas, но сигналы отключены
    expect(r.profileVersion).toBe('custom-7');
    expect(r.ruleVersion).toBe(base.rule_version);
  });
});

describe('RiskEngine.groupIncidents', () => {
  it('объединяет соседей одной family и эскалирует severity при сочетании сигналов', () => {
    const events = [
      ev('t1', 'TAB_HIDDEN', 100.0, 104.0),
      ev('t2', 'TAB_HIDDEN', 110.0, 112.0), // gap 6s < 20s -> merge
      ev('t3', 'TAB_HIDDEN', 200.0, 203.0), // новый инцидент
      ev('f1', 'FACE_MISSING', 101.0, 106.0), // независимая family, есть gamma face_missing+tab_hidden
      ev('p0', 'PHONE_DETECTED', 300.0, 300.3), // неподтверждённый — не создаёт инцидент
      ev('c1', 'CAMERA_LOST', 400.0, 405.0), // технический
    ];
    const groups = engine.groupIncidents(events, 500.0);
    const byFamily = new Map<string, typeof groups>();
    for (const g of groups) {
      byFamily.set(g.family, [...(byFamily.get(g.family) ?? []), g]);
    }
    const focus = byFamily.get('browser_focus')!;
    expect(focus).toHaveLength(2);
    const first = focus[0]!;
    expect(first.eventIds).toEqual(['t1', 't2']);
    expect(first.escalated).toBe(true);
    expect(first.severity).toBe('high');
    expect(first.baseSeverity).toBe('medium');
    expect(first.coOccurringFamilies).toContain('face');
    expect(first.factors).toEqual({ TAB_HIDDEN: 2 });
    expect(focus[1]!.escalated).toBe(false);
    expect(groups.every((g) => !g.eventIds.includes('p0'))).toBe(true);
    const tech = byFamily.get('device')![0]!;
    expect(tech.category).toBe('technical');
    expect(tech.key).toBe(`device:${groups.indexOf(tech)}`);
  });

  it('now по умолчанию — конец последнего события; пустой список -> []', () => {
    expect(engine.groupIncidents([])).toEqual([]);
    const groups = engine.groupIncidents([ev('f', 'FACE_MISSING', 100.0, null, 1.0, 1.0), ev('x', 'UNKNOWN_TYPE', 1.0, 2.0)]);
    // продолжающееся событие: end_or(started_at) => длительность 0 < confirmation 3s -> не подтверждено
    expect(groups).toEqual([]);
    const later = engine.groupIncidents([ev('f', 'FACE_MISSING', 100.0, null, 1.0, 1.0)], 110.0);
    expect(later).toHaveLength(1);
    expect(later[0]!.endedAt).toBe(110.0);
    expect(later[0]!.primaryType).toBe('FACE_MISSING');
  });

  it('явная severity (PROCTOR_MANUAL) учитывается в base severity', () => {
    const groups = engine.groupIncidents([ev('m', 'PROCTOR_MANUAL', 10.0, 10.0, 1.0, 1.0, 'high')], 20.0);
    expect(groups[0]!.baseSeverity).toBe('high');
    expect(groups[0]!.severity).toBe('high');
    expect(groups[0]!.escalated).toBe(false);
  });
});

describe('RiskEngine.eventsFromDicts', () => {
  it('применяет значения по умолчанию и синоним quality_score', () => {
    const [a, b] = RiskEngine.eventsFromDicts([
      { id: 7, event_type: 'TAB_HIDDEN', started_at: '100.5' },
      { id: 'b', event_type: 'FACE_MISSING', started_at: 1, ended_at: 2, quality_score: 0.4, confidence: 0.8, severity: 'high', source: 'server' },
    ]);
    expect(a).toEqual({ id: '7', eventType: 'TAB_HIDDEN', startedAt: 100.5, endedAt: null, confidence: 1.0, quality: 1.0, severity: null, source: 'client_ai' });
    expect(b).toEqual({ id: 'b', eventType: 'FACE_MISSING', startedAt: 1, endedAt: 2, confidence: 0.8, quality: 0.4, severity: 'high', source: 'server' });
  });

  it('отклоняет неизвестную severity и нечисловое время', () => {
    expect(() => RiskEngine.eventsFromDicts([{ id: 1, event_type: 'TAB_HIDDEN', started_at: 1, severity: 'critical' }])).toThrow(RangeError);
    expect(() => RiskEngine.eventsFromDicts([{ id: 1, event_type: 'TAB_HIDDEN', started_at: 'abc' }])).toThrow(TypeError);
  });
});

describe('утилиты', () => {
  it('clip01', () => {
    expect(clip01(-0.5)).toBe(0.0);
    expect(clip01(1.5)).toBe(1.0);
    expect(clip01(0.25)).toBe(0.25);
  });

  it('round6 повторяет Python round(x, 6), включая half-to-even на точных ничьих', () => {
    expect(round6(0.63)).toBe(0.63);
    expect(round6(1 / 3)).toBe(0.333333);
    expect(round6(2 / 3)).toBe(0.666667);
    expect(round6(0.1234567)).toBe(0.123457);
    expect(round6(0.0078125)).toBe(0.007812); // 1/128: ничья -> чётное
    expect(round6(0.0234375)).toBe(0.023438); // 3/128: ничья -> чётное
    expect(round6(-0.0078125)).toBe(-0.007812);
    expect(round6(1.0)).toBe(1.0);
    expect(round6(0.0)).toBe(0.0);
  });

  it('результат детерминирован и не зависит от порядка событий', () => {
    const events = [
      ev('p', 'PHONE_DETECTED', 100.0, 103.0, 1.0, 1.0),
      ev('h', 'HEAD_AWAY', 95.0, 110.0, 1.0, 1.0),
      ev('v', 'VOICE_ACTIVITY', 105.0, null, 0.6, 0.9),
      ev('c', 'CAMERA_LOST', 100.0, null, 1.0, 1.0),
    ];
    const a = engine.evaluate(events, 110.0).toDict();
    const b = engine.evaluate([...events].reverse(), 110.0).toDict();
    expect(b).toEqual(a);
    expect(Object.keys(a)).toEqual([
      'at', 'score', 'raw_score', 'level', 'academic_score', 'technical_score',
      'contributions', 'interactions', 'technical', 'unconfirmed',
      'profile_version', 'rule_version', 'evidence_trigger',
    ]);
    expect(Object.keys(a.contributions[0]!)).toEqual(['signal', 's', 'q', 'w', 'contribution', 'event_ids']);
    expect(Object.keys(a.interactions[0]!)).toEqual(['signals', 'gamma', 'contribution']);
  });
});
