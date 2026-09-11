import { describe, expect, it } from 'vitest';

import {
  RULE_VERSION,
  categoryForEventType,
  defaultSeverityForEventType,
  eventCatalog,
  familyForEventType,
  gammaKey,
  levelFor,
  loadProfile,
  loadProfilesDocument,
  profileFromDict,
  signalForEventType,
  signalSpec,
  sortedGammas,
  technicalWeight,
  toDict,
  weight,
} from '../src/index';
import type { ProfileName } from '../src/index';

describe('profiles.json', () => {
  it('версия правил берётся из документа (ТЗ §15, ADR-007)', () => {
    const doc = loadProfilesDocument();
    expect(RULE_VERSION).toBe('rules-1.0.0');
    expect(doc.rule_version).toBe(RULE_VERSION);
    expect(Object.keys(doc.profiles).sort()).toEqual(['balanced', 'low', 'strict']);
  });

  it('документы только для чтения', () => {
    expect(Object.isFrozen(loadProfilesDocument())).toBe(true);
    expect(Object.isFrozen(loadProfilesDocument().profiles)).toBe(true);
    expect(Object.isFrozen(eventCatalog().events)).toBe(true);
  });

  it.each<ProfileName>(['low', 'balanced', 'strict'])('профиль %s: id, версия, дата, автор', (name) => {
    const p = loadProfile(name);
    expect(p.id).toBe(name);
    expect(p.version).toBe(`${name}-1.0.0`);
    expect(p.createdAt).not.toBe('');
    expect(p.author).toBe('system');
    expect(p.ruleVersion).toBe(RULE_VERSION);
    expect(p.disabledSignals.size).toBe(0);
    for (const g of p.gammas.values()) {
      expect(g.a <= g.b).toBe(true);
      expect(p.gammas.get(gammaKey(g.b, g.a))).toBe(g);
    }
    // все academic-сигналы каталога имеют вес, все technical — technical_weight
    for (const e of eventCatalog().events) {
      const spec = signalSpec(p, e.signal);
      expect(spec.category).toBe(e.category);
      if (e.category === 'technical') {
        expect(technicalWeight(p, e.signal)).toBeGreaterThan(0);
      } else {
        expect(Object.hasOwn(p.weights, e.signal)).toBe(true);
      }
    }
  });

  it('custom = копия balanced; регистр имени не важен', () => {
    const custom = loadProfile('custom');
    expect(toDict(custom)).toEqual(toDict(loadProfile('balanced')));
    expect(toDict(loadProfile('Balanced' as ProfileName))).toEqual(toDict(custom));
  });

  it('неизвестный профиль -> ошибка', () => {
    expect(() => loadProfile('paranoid' as ProfileName)).toThrow(RangeError);
  });

  it('γ-пары сортируются лексикографически как sorted(dict.items()) в Python', () => {
    const p = loadProfile('balanced');
    const pairs = sortedGammas(p).map((g) => `${g.a}+${g.b}`);
    expect(pairs).toEqual([...pairs].sort());
    expect(pairs[0]).toBe('book_paper+head_away');
    expect(p.gammas.get(gammaKey('head_away', 'phone'))?.gamma).toBe(0.2);
  });

  it('toDict -> profileFromDict — идемпотентный круг', () => {
    for (const name of ['low', 'balanced', 'strict'] as const) {
      const d = toDict(loadProfile(name));
      expect(toDict(profileFromDict(d))).toEqual(d);
      expect(d.gammas[0]).toEqual({ a: 'head_away', b: 'phone', gamma: d.gammas[0]!.gamma }); // порядок вставки, пара отсортирована
    }
  });

  it('значения по умолчанию для пустого словаря', () => {
    const p = profileFromDict({});
    expect(p.id).toBe('custom');
    expect(p.version).toBe('custom-0');
    expect(p.windowSeconds).toBe(120);
    expect(p.decayTauSeconds).toBe(30);
    expect(p.smoothingAlpha).toBe(0.3);
    expect(p.minQuality).toBe(0.3);
    expect(p.levels).toEqual({ medium: 0.35, high: 0.65 });
    expect(p.severityEscalationMinFamilies).toBe(2);
    expect(p.gammas.size).toBe(0);
    expect(weight(p, 'phone')).toBe(0.0);
    expect(signalSpec(p, 'phone').saturationSeconds).toBe(3); // спецификации сигналов из profiles.json
    expect(signalSpec(p, 'unknown_signal')).toEqual({ name: 'unknown_signal', category: 'academic', saturationSeconds: 10, confirmationSeconds: 0 });
    expect(p.ruleVersion).toBe(RULE_VERSION);
  });

  it('числовые строки принимаются как float()/int() в Python', () => {
    const p = profileFromDict({ window_seconds: '90' as unknown as number, severity_escalation_min_families: 3.9, weights: { phone: '0.5' as unknown as number } });
    expect(p.windowSeconds).toBe(90);
    expect(p.severityEscalationMinFamilies).toBe(3);
    expect(weight(p, 'phone')).toBe(0.5);
    expect(() => profileFromDict({ window_seconds: 'abc' as unknown as number })).toThrow(TypeError);
  });

  it('disabledSignals: опция имеет приоритет, пустой набор игнорируется (как в Python)', () => {
    const fromOption = loadProfile('balanced', { disabledSignals: ['phone'] });
    expect(weight(fromOption, 'phone')).toBe(0.0);
    expect(toDict(fromOption).disabled_signals).toEqual(['phone']);
    const fromData = profileFromDict({ disabled_signals: ['head_away', 'gaze_away'] }, { disabledSignals: new Set() });
    expect([...fromData.disabledSignals].sort()).toEqual(['gaze_away', 'head_away']);
  });

  it('levelFor использует пороги профиля и значения по умолчанию', () => {
    const strict = loadProfile('strict');
    expect(levelFor(strict, 0.3)).toBe('medium');
    expect(levelFor(strict, 0.55)).toBe('high');
    expect(levelFor(strict, 0.29)).toBe('low');
    const noLevels = profileFromDict({ levels: {} });
    expect(levelFor(noLevels, 0.35)).toBe('medium');
    expect(levelFor(noLevels, 0.65)).toBe('high');
  });
});

describe('events.json', () => {
  it('каталог событий (ТЗ §34): 22 типа, индексы', () => {
    expect(eventCatalog().events).toHaveLength(22);
    expect(signalForEventType('PHONE_DETECTED')).toBe('phone');
    expect(familyForEventType('TAB_HIDDEN')).toBe('browser_focus');
    expect(categoryForEventType('CAMERA_LOST')).toBe('technical');
    expect(defaultSeverityForEventType('MULTIPLE_FACES')).toBe('high');
  });

  it('неизвестный тип: signal/family = null, category academic, severity medium', () => {
    expect(signalForEventType('NOPE')).toBeNull();
    expect(familyForEventType('NOPE')).toBeNull();
    expect(categoryForEventType('NOPE')).toBe('academic');
    expect(defaultSeverityForEventType('NOPE')).toBe('medium');
  });
});
