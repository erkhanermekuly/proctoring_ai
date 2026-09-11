import { describe, it, expect } from 'vitest';
import { emptyPolicyDraft, hasErrors, toBody, validatePolicyDraft } from '../policyForm';

describe('валидация формы политики', () => {
  it('значения по умолчанию корректны (Hybrid, evidence 8/8, 2–10 FPS)', () => {
    const d = emptyPolicyDraft();
    d.name = 'Базовая';
    expect(d.mode).toBe('HYBRID');
    expect(hasErrors(validatePolicyDraft(d))).toBe(false);
  });

  it('требует название политики', () => {
    expect(validatePolicyDraft(emptyPolicyDraft()).name).toEqual({ rule: 'required' });
  });

  it('ограничивает evidence pre/post диапазоном 5–10 секунд (ТЗ §16)', () => {
    const d = emptyPolicyDraft();
    d.name = 'Тест';
    d.evidence.pre_seconds = 4;
    d.evidence.post_seconds = 11;
    const errors = validatePolicyDraft(d);
    expect(errors['evidence.pre_seconds']).toEqual({ rule: 'range', min: 5, max: 10 });
    expect(errors['evidence.post_seconds']).toEqual({ rule: 'range', min: 5, max: 10 });

    d.evidence.pre_seconds = 5;
    d.evidence.post_seconds = 10;
    const ok = validatePolicyDraft(d);
    expect(ok['evidence.pre_seconds']).toBeUndefined();
    expect(ok['evidence.post_seconds']).toBeUndefined();
  });

  it('ограничивает inference диапазоном 2–10 FPS и проверяет порядок min/max', () => {
    const d = emptyPolicyDraft();
    d.name = 'Тест';
    d.inference.min_fps = 1;
    expect(validatePolicyDraft(d)['inference.min_fps']).toEqual({ rule: 'range', min: 2, max: 10 });

    d.inference.min_fps = 12;
    expect(validatePolicyDraft(d)['inference.min_fps']).toEqual({ rule: 'range', min: 2, max: 10 });

    d.inference.min_fps = 8;
    d.inference.max_fps = 4;
    expect(validatePolicyDraft(d)['inference.min_fps']).toEqual({ rule: 'order' });

    d.inference.max_fps = 10;
    expect(hasErrors(validatePolicyDraft(d))).toBe(false);
  });

  it('требует хотя бы один бэкенд inference и проверяет остальные диапазоны', () => {
    const d = emptyPolicyDraft();
    d.name = 'Тест';
    d.inference.backend_preference = [];
    d.identity.threshold = 1.5;
    d.offline.grace_seconds = 4000;
    const errors = validatePolicyDraft(d);
    expect(errors['inference.backend_preference']).toEqual({ rule: 'empty' });
    expect(errors['identity.threshold']).toEqual({ rule: 'range', min: 0, max: 1 });
    expect(errors['offline.grace_seconds']).toEqual({ rule: 'range', min: 0, max: 3600 });
  });

  it('в тело запроса попадают все секции политики', () => {
    const d = emptyPolicyDraft();
    d.name = '  Экзаменационная  ';
    const body = toBody(d);
    expect(body.name).toBe('Экзаменационная');
    expect(Object.keys(body)).toEqual(
      expect.arrayContaining(['detectors', 'thresholds', 'identity', 'evidence', 'offline', 'browser', 'privacy', 'inference', 'ai_profile_id', 'is_template']),
    );
  });
});
