/**
 * Эталонные векторы `vectors.json` сгенерированы Python-реализацией
 * (`python/tests/generate_vectors.py`). TS-порт обязан воспроизводить их
 * с точностью 1e-6 (ADR-007: воспроизводимость).
 */
import { describe, expect, it } from 'vitest';

import { RULE_VERSION, RiskEngine, loadProfile } from '../src/index';
import type {
  ContributionDict,
  IncidentGroupDict,
  InteractionDict,
  ProfileName,
  RiskEventDict,
} from '../src/index';
import vectorsJson from '../vectors.json';

interface Probe {
  at: number;
  previous_smoothed: number | null;
  raw_score: number;
  score: number;
  technical_score: number;
  level: string;
  contributions?: ContributionDict[];
  interactions?: InteractionDict[];
}

interface VectorCase {
  name: string;
  profile: ProfileName;
  events: RiskEventDict[];
  probes: Probe[];
  now?: number;
  incidents?: IncidentGroupDict[];
}

interface VectorsDocument {
  version: string;
  rule_version: string;
  cases: VectorCase[];
}

const vectors = vectorsJson as unknown as VectorsDocument;
const EPS = 1e-6;

function expectClose(actual: number, expected: number, label: string): void {
  expect(Math.abs(actual - expected), `${label}: ${actual} vs ${expected}`).toBeLessThanOrEqual(EPS);
}

describe('vectors.json', () => {
  it('содержит кейсы и ту же версию правил', () => {
    expect(vectors.cases.length).toBeGreaterThan(0);
    expect(vectors.rule_version).toBe(RULE_VERSION);
  });

  for (const c of vectors.cases) {
    describe(c.name, () => {
      const engine = new RiskEngine(loadProfile(c.profile));
      const events = RiskEngine.eventsFromDicts(c.events);

      for (const probe of c.probes) {
        it(`evaluate(at=${probe.at}, prev=${probe.previous_smoothed ?? 'null'})`, () => {
          const r = engine.evaluate(events, probe.at, probe.previous_smoothed);
          expectClose(r.rawScore, probe.raw_score, 'raw_score');
          expectClose(r.smoothedScore, probe.score, 'score');
          expectClose(r.technicalScore, probe.technical_score, 'technical_score');
          expect(r.level).toBe(probe.level);
          expect(r.ruleVersion).toBe(vectors.rule_version);

          const d = r.toDict();
          expectClose(d.raw_score, probe.raw_score, 'toDict.raw_score');
          expectClose(d.score, probe.score, 'toDict.score');
          expectClose(d.academic_score, probe.raw_score, 'toDict.academic_score');
          expectClose(d.technical_score, probe.technical_score, 'toDict.technical_score');
          expect(d.level).toBe(probe.level);
          expect(d.at).toBe(probe.at);

          if (probe.contributions !== undefined) {
            expect(d.contributions.map((x) => x.signal)).toEqual(probe.contributions.map((x) => x.signal));
            probe.contributions.forEach((exp, i) => {
              const got = d.contributions[i]!;
              expectClose(got.s, exp.s, `contributions[${i}].s`);
              expectClose(got.q, exp.q, `contributions[${i}].q`);
              expectClose(got.w, exp.w, `contributions[${i}].w`);
              expectClose(got.contribution, exp.contribution, `contributions[${i}].contribution`);
              expect(got.event_ids).toEqual(exp.event_ids);
            });
          }
          if (probe.interactions !== undefined) {
            expect(d.interactions.map((x) => x.signals)).toEqual(probe.interactions.map((x) => x.signals));
            probe.interactions.forEach((exp, i) => {
              const got = d.interactions[i]!;
              expectClose(got.gamma, exp.gamma, `interactions[${i}].gamma`);
              expectClose(got.contribution, exp.contribution, `interactions[${i}].contribution`);
            });
          }
        });
      }

      const chained = c.probes.filter((p) => p.previous_smoothed !== null);
      if (chained.length > 0) {
        it('timeline() воспроизводит цепочку EMA', () => {
          const first = c.probes[0]!;
          const last = c.probes[c.probes.length - 1]!;
          const step = c.probes[1]!.at - first.at;
          const tl = engine.timeline(events, first.at, last.at, step);
          expect(tl.map((s) => s.at)).toEqual(c.probes.map((p) => p.at));
          tl.forEach((snap, i) => {
            const probe = c.probes[i]!;
            expectClose(snap.rawScore, probe.raw_score, `timeline[${i}].raw`);
            expectClose(snap.smoothedScore, probe.score, `timeline[${i}].score`);
            expectClose(snap.technicalScore, probe.technical_score, `timeline[${i}].technical`);
            expect(snap.level).toBe(probe.level);
            const d = snap.toDict();
            expect(Object.keys(d)).toEqual(['at', 'raw_score', 'score', 'level', 'technical_score', 'top_factors']);
          });
        });
      }

      if (c.incidents !== undefined) {
        it('groupIncidents() совпадает с эталоном', () => {
          const groups = engine.groupIncidents(events, c.now ?? null).map((g) => g.toDict());
          const expected = c.incidents!;
          expect(groups.map((g) => [g.family, g.event_ids, g.severity])).toEqual(
            expected.map((g) => [g.family, g.event_ids, g.severity]),
          );
          expected.forEach((exp, i) => {
            const got = groups[i]!;
            expect(got.key).toBe(exp.key);
            expect(got.family).toBe(exp.family);
            expect(got.primary_type).toBe(exp.primary_type);
            expect(got.category).toBe(exp.category);
            expect(got.severity).toBe(exp.severity);
            expect(got.base_severity).toBe(exp.base_severity);
            expect(got.escalated).toBe(exp.escalated);
            expect(got.event_ids).toEqual(exp.event_ids);
            expect(got.event_types).toEqual(exp.event_types);
            expect(got.factors).toEqual(exp.factors);
            expect(got.co_occurring_families).toEqual(exp.co_occurring_families);
            expectClose(got.started_at, exp.started_at, `incidents[${i}].started_at`);
            expectClose(got.ended_at, exp.ended_at, `incidents[${i}].ended_at`);
            expectClose(got.max_confidence, exp.max_confidence, `incidents[${i}].max_confidence`);
            expectClose(got.mean_quality, exp.mean_quality, `incidents[${i}].mean_quality`);
          });
        });
      }
    });
  }
});
