import { describe, it, expect, vi } from 'vitest';
import { applyServerTime, getClockOffsetMs, refreshTokens, serverNow, tokens } from '../client';

describe('серверное время — источник истины (ТЗ §11, §23)', () => {
  it('вычисляет сдвиг часов с учётом RTT', () => {
    const started = Date.now() - 200;
    const server = new Date(Date.now() + 60_000).toISOString();
    const offset = applyServerTime(server, started);
    expect(offset).toBeGreaterThan(59_000);
    expect(getClockOffsetMs()).toBe(offset);
    expect(serverNow().getTime() - Date.now()).toBeGreaterThan(59_000);
  });
});

describe('обновление токенов не затирает новый вход', () => {
  it('поздний 401 на /auth/refresh не стирает токены, полученные входом во время запроса', async () => {
    tokens.set(null, null);
    let answer: (r: Response) => void = () => undefined;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>((r) => (answer = r)));
    const pending = refreshTokens();
    tokens.set('fresh-access', 'fresh-refresh'); // пользователь вошёл, пока проверялась старая сессия
    answer(new Response('{}', { status: 401 }));
    expect(await pending).toBe(true);
    expect(tokens.accessToken).toBe('fresh-access');
    expect(tokens.refresh).toBe('fresh-refresh');
    fetchMock.mockRestore();
    tokens.set(null, null);
  });

  it('401 без параллельного входа по-прежнему сбрасывает сессию', async () => {
    tokens.set('old-access', 'old-refresh');
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 401 }));
    expect(await refreshTokens()).toBe(false);
    expect(tokens.accessToken).toBeNull();
    expect(tokens.refresh).toBeNull();
    fetchMock.mockRestore();
  });
});
