import { describe, it, expect, beforeEach } from 'vitest';
import { answersStore } from '../exam/answersStore';

describe('answersStore (IndexedDB, ТЗ §11/§23)', () => {
  beforeEach(async () => {
    await answersStore.clear('s1');
  });

  it('сохраняет ответ локально до подтверждения и удаляет после ack', async () => {
    const p = await answersStore.put('s1', 'q1', { text: 'A' });
    expect((await answersStore.pending('s1')).map((x) => x.question_id)).toEqual(['q1']);
    await answersStore.ack('s1', 'q1', p.idempotency_key, 1);
    expect(await answersStore.pending('s1')).toHaveLength(0);
    const local = await answersStore.local('s1');
    expect(local[0]?.version).toBe(1);
  });

  it('не удаляет более новую ревизию при устаревшем ack', async () => {
    const p1 = await answersStore.put('s1', 'q1', { text: 'A' });
    const p2 = await answersStore.put('s1', 'q1', { text: 'B' });
    expect(p1.idempotency_key).not.toBe(p2.idempotency_key);
    await answersStore.ack('s1', 'q1', p1.idempotency_key, 1);
    const pending = await answersStore.pending('s1');
    expect(pending).toHaveLength(1);
    expect(pending[0]?.answer).toEqual({ text: 'B' });
  });

  it('seed не перезаписывает более новые локальные версии', async () => {
    await answersStore.seed('s1', [{ question_id: 'q1', answer: { text: 'srv' }, version: 3, updated_at: '2026-01-01T00:00:00Z' }]);
    await answersStore.seed('s1', [{ question_id: 'q1', answer: { text: 'old' }, version: 2, updated_at: '2026-01-01T00:00:00Z' }]);
    const local = await answersStore.local('s1');
    expect(local[0]?.answer).toEqual({ text: 'srv' });
    expect(local[0]?.version).toBe(3);
  });

  it('изолирует сессии', async () => {
    await answersStore.put('s1', 'q1', { text: 'A' });
    await answersStore.put('s2', 'q1', { text: 'B' });
    expect(await answersStore.pending('s2')).toHaveLength(1);
    await answersStore.clear('s2');
    expect(await answersStore.pending('s1')).toHaveLength(1);
  });
});
