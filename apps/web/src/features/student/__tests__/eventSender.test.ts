import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ApiError } from '@/shared/api/client';

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return { ...actual, studentApi: { ...actual.studentApi, events: vi.fn() } };
});
import { studentApi } from '../api';
import { EventSender } from '../exam/proctoringAdapter';

const ev = (seq: number) => ({ client_event_id: `e${seq}`, seq, event_type: 'FACE_MISSING', started_at: new Date().toISOString() }) as never;
const err = (status: number) => new ApiError(status, { error: { code: 'x', message: 'x' } } as never, 'x');

describe('EventSender — повторы только там, где они помогут (ТЗ §23)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(studentApi.events).mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('409 «сессия завершена» — окончательно: буфер очищен, повторов больше нет', async () => {
    vi.mocked(studentApi.events).mockRejectedValue(err(409));
    const s = new EventSender('s1');
    s.push(ev(1));
    await s.flush();
    expect(s.isClosed).toBe(true);
    expect(s.pending).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(studentApi.events).toHaveBeenCalledTimes(1);
    s.push(ev(2)); // после закрытия новые события не принимаются
    expect(s.pending).toBe(0);
  });

  it('сеть или 5xx — повтор с нарастающей паузой, затем досылка', async () => {
    vi.mocked(studentApi.events)
      .mockRejectedValueOnce(err(503))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({ acked_event_seq: 1 } as never);
    const s = new EventSender('s1');
    s.push(ev(1));
    await s.flush();
    expect(s.pending).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000); // 2 с
    expect(studentApi.events).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3_999); // пауза выросла до 4 с — ещё рано
    expect(studentApi.events).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(studentApi.events).toHaveBeenCalledTimes(3);
    expect(s.pending).toBe(0);
    expect(s.ackedSeq).toBe(1);
  });

  it('422 — битый батч отбрасывается, отправщик продолжает работать', async () => {
    vi.mocked(studentApi.events).mockRejectedValueOnce(err(422)).mockResolvedValue({ acked_event_seq: 2 } as never);
    const s = new EventSender('s1');
    s.push(ev(1));
    await s.flush();
    expect(s.pending).toBe(0);
    expect(s.isClosed).toBe(false);
    s.push(ev(2));
    await s.flush();
    expect(s.ackedSeq).toBe(2);
  });
});
