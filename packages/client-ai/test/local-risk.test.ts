import { describe, expect, it } from 'vitest';
import { loadProfile } from '@proctoring/risk-engine';
import { LocalRiskTracker, resolveRiskProfile } from '../src/risk/local-risk';
import type { DetectorEmission } from '../src/detectors/types';

const T0 = 1_700_000_000_000;
const emission = (type: DetectorEmission['eventType'], phase: DetectorEmission['phase'], startMs: number, endMs: number | null, conf = 0.9, quality = 1): DetectorEmission => ({
  eventType: type,
  detector: 'test',
  phase,
  episodeId: `${type}-ep`,
  segmentIndex: 0,
  startedAtMs: startMs,
  endedAtMs: endMs,
  confidence: conf,
  quality,
  severity: null,
  payload: {},
});

describe('LocalRiskTracker с реальным @proctoring/risk-engine (ТЗ §15, §16)', () => {
  it('подтверждённый high-эпизод и порог raw ≥ evidence_trigger дают триггер evidence', () => {
    const tracker = new LocalRiskTracker(loadProfile('balanced'));
    const r0 = tracker.evaluate(T0);
    expect(r0.score).toBe(0);
    expect(r0.evidenceTrigger).toBe(false);
    tracker.track({ emission: emission('PHONE_DETECTED', 'open', T0, null), clientEventId: 'PHONE_DETECTED-ep', severity: 'high' });
    const r1 = tracker.evaluate(T0 + 100);
    expect(r1.triggerReasons).toContain('high:PHONE_DETECTED');
    expect(r1.evidenceTrigger).toBe(true);
    // ещё не подтверждён temporal confirmation (2 с) — вклад 0
    expect(r1.rawScore).toBe(0);
    const r2 = tracker.evaluate(T0 + 3500);
    expect(r2.rawScore).toBeGreaterThanOrEqual(0.3);
    expect(r2.triggerReasons).toContain('risk_threshold');
    expect(r2.topFactors[0]?.signal).toBe('phone');
    expect(r2.rawScore).toBeCloseTo(0.63, 2);
    // level считается по сглаженному score (EMA): после нескольких секунд выходит на medium
    let rr = r2;
    for (let i = 1; i <= 10; i++) rr = tracker.evaluate(T0 + 3500 + i * 1000);
    expect(rr.level).toBe('medium');
    tracker.track({ emission: emission('PHONE_DETECTED', 'close', T0, T0 + 4000), clientEventId: 'phone-close', severity: 'high' });
    const r3 = tracker.evaluate(T0 + 60_000);
    expect(r3.rawScore).toBeLessThan(r2.rawScore);
    expect(r3.evidenceTrigger).toBe(false);
    expect(tracker.eventIdsInWindow()).toContain('phone-close');
  });

  it('технические события не повышают academic risk; низкое качество снижает вклад', () => {
    const tracker = new LocalRiskTracker(loadProfile('balanced'));
    tracker.track({ emission: emission('NETWORK_LOST', 'open', T0, null), clientEventId: 'net', severity: 'low' });
    const r = tracker.evaluate(T0 + 30_000);
    expect(r.rawScore).toBe(0);
    expect(r.technicalScore).toBeGreaterThan(0);
    tracker.track({ emission: emission('FACE_MISSING', 'open', T0, null, 0.9, 0.1), clientEventId: 'fm', severity: 'medium' });
    const r2 = tracker.evaluate(T0 + 30_000);
    expect(r2.rawScore).toBe(0); // quality < min_quality → не подтверждено
    expect(r2.evidenceTrigger).toBe(false);
  });

  it('requestEvidence даёт manual-триггер; resolveRiskProfile понимает dict/kind/пусто', () => {
    const tracker = new LocalRiskTracker(resolveRiskProfile({ kind: 'strict' }));
    expect(tracker.profile.id).toBe('strict');
    tracker.requestEvidence('proctor_request', ['x']);
    const r = tracker.evaluate(T0);
    expect(r.triggerReasons).toEqual(['manual:proctor_request']);
    expect(tracker.lastTriggerEventIds).toEqual(['x']);
    expect(resolveRiskProfile({}).id).toBe('balanced');
    expect(resolveRiskProfile({ id: 'custom', weights: { phone: 0.9 }, evidence_trigger: 0.2 }).evidenceTrigger).toBe(0.2);
    expect(resolveRiskProfile({ kind: 'balanced', version: 'balanced-1.0.0', config: { weights: { phone: 0.5 } } }).weights.phone).toBe(0.5);
    expect(resolveRiskProfile({}, ['gaze_away']).disabledSignals.has('gaze_away')).toBe(true);
  });
});
