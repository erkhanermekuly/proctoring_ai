import { describe, expect, it } from 'vitest';
import type { ClientProctoringEvent } from '@proctoring/contracts';
import { EventQueue } from '../src/events/queue';
import { emissionToEvent, resolveSeverity, modelVersionFor } from '../src/events/factory';
import { instantEmission } from '../src/detectors/types';

const ev = (id: string): Omit<ClientProctoringEvent, 'seq'> => ({
  client_event_id: id,
  event_type: 'TAB_HIDDEN',
  source: 'client_browser',
  detector: 'browser_guard',
  model_version: null,
  confidence: 1,
  quality_score: 1,
  severity: 'medium',
  started_at: '2026-09-09T00:00:00.000Z',
  ended_at: null,
  payload: {},
});

describe('EventQueue (ТЗ §23)', () => {
  it('seq, drain(limit), ack, дедуп', async () => {
    const q = new EventQueue({ sessionId: 's1', persist: false, initialSeq: 10 });
    await q.init();
    expect(q.push(ev('a'))?.seq).toBe(11);
    expect(q.push(ev('b'))?.seq).toBe(12);
    expect(q.push(ev('a'))).toBeNull();
    expect(q.push(ev('c'))?.seq).toBe(13);
    expect(q.drain(2).map((e) => e.client_event_id)).toEqual(['a', 'b']);
    expect(q.drain(2).map((e) => e.client_event_id)).toEqual(['a', 'b']);
    expect(q.ack(12)).toBe(2);
    expect(q.size).toBe(1);
    expect(q.ackedSeq).toBe(12);
    expect(q.has('a')).toBe(false);
  });

  it('персистентность: события переживают пересоздание очереди', async () => {
    const q = new EventQueue({ sessionId: 's-persist', persist: true, dbName: 'test-events' });
    await q.init();
    q.push(ev('p1'));
    q.push(ev('p2'));
    await new Promise((r) => setTimeout(r, 20));
    const q2 = new EventQueue({ sessionId: 's-persist', persist: true, dbName: 'test-events' });
    await q2.init();
    expect(q2.size).toBe(2);
    expect(q2.lastSeq).toBe(2);
    expect(q2.push(ev('p1'))).toBeNull();
    expect(q2.push(ev('p3'))?.seq).toBe(3);
    q2.ack(3);
    await new Promise((r) => setTimeout(r, 20));
    const q3 = new EventQueue({ sessionId: 's-persist', persist: true, dbName: 'test-events' });
    await q3.init();
    expect(q3.size).toBe(0);
  });
});

describe('фабрика событий', () => {
  it('severity в пределах каталога, model_version по детектору, ISO-метки', () => {
    expect(resolveSeverity('HEAD_AWAY', 'medium')).toBe('medium');
    expect(resolveSeverity('HEAD_AWAY', 'high')).toBe('low');
    expect(resolveSeverity('GAZE_AWAY', null)).toBe('low');
    expect(modelVersionFor('face_presence', { face_api: 'face_api-0.22.2' })).toBe('face_api-0.22.2');
    expect(modelVersionFor('phone_object', { coco_ssd: 'coco_ssd-mobilenet_v2-2.2.2' })).toBe('coco_ssd-mobilenet_v2-2.2.2');
    expect(modelVersionFor('browser_guard', {})).toBeNull();
    expect(modelVersionFor('voice_activity', {})).toBe('audio_rms-1.0');
    const e = emissionToEvent(instantEmission('COPY_PASTE', 'browser_guard', 1_700_000_000_000, { payload: { action: 'copy' } }), { modelVersions: {} });
    expect(e.source).toBe('client_browser');
    expect(e.severity).toBe('medium');
    expect(e.started_at).toBe('2023-11-14T22:13:20.000Z');
    expect(e.ended_at).toBe(e.started_at);
    expect(e.payload.phase).toBe('instant');
  });
});
