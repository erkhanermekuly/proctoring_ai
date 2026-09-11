import { describe, it, expect } from 'vitest';
import { emptyPolicyDraft, hasErrors, sensitivityEffect, toBody, toDraft, validatePolicyDraft } from '../policyForm';
import type { Policy } from '../api';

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

  it('чувствительность AI (OpenProctorAI, ADR-022): дефолты, диапазоны, передача в теле', () => {
    const d = emptyPolicyDraft();
    d.name = 'Тест';
    expect(d.sensitivity).toMatchObject({ gaze_sensitivity: 55, head_movement_sensitivity: 55, phone_detection_sensitivity: 60, multiple_person_sensitivity: 65, audio_sensitivity: 55, tab_switch_sensitivity: 70, object_confidence: 0.25, detect_noise: true });
    expect(d.detectors.gaze_proxy).toBe(true);
    expect(d.identity.threshold).toBe(0.4);
    d.sensitivity.gaze_sensitivity = 120;
    d.sensitivity.object_confidence = 0.05;
    const errors = validatePolicyDraft(d);
    expect(errors['sensitivity.gaze_sensitivity']).toEqual({ rule: 'range', min: 0, max: 100 });
    expect(errors['sensitivity.object_confidence']).toEqual({ rule: 'range', min: 0.1, max: 0.85 });
    d.sensitivity.gaze_sensitivity = 80;
    d.sensitivity.object_confidence = 0.3;
    expect(hasErrors(validatePolicyDraft(d))).toBe(false);
    expect(toBody(d).sensitivity).toMatchObject({ gaze_sensitivity: 80, object_confidence: 0.3 });
  });

  it('старая политика без sensitivity получает значения по умолчанию', () => {
    const d = toDraft({ id: 'p', name: 'Старая', mode: 'HYBRID', detectors: {}, thresholds: {}, identity: {}, evidence: {}, offline: {}, browser: {}, privacy: {}, inference: {}, ai_profile_id: null } as unknown as Policy);
    expect(d.sensitivity.tab_switch_sensitivity).toBe(70);
  });

  it('подсказки слайдеров — формулы proctoringSensitivity.ts', () => {
    expect(sensitivityEffect('gaze_sensitivity', 0)).toEqual({ threshold: 0.18, debounceSeconds: 14 });
    expect(sensitivityEffect('tab_switch_sensitivity', 100).debounceSeconds).toBeCloseTo(0.6, 6);
    expect(sensitivityEffect('audio_sensitivity', 100).threshold).toBeCloseTo(0.018, 6);
    expect(sensitivityEffect('head_movement_sensitivity', 50).debounceSeconds).toBeNull();
  });
});
