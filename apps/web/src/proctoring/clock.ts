/**
 * Серверные часы прокторинга (A-4/B3): метки событий ставятся по серверному времени, а не
 * по часам ПК студента. Смещение `server - local` обновляется из каждого ответа, который несёт
 * `server_time` (sync-state, ответ приёма событий, 422 EVENT_TIMESTAMP_OUT_OF_RANGE, ping и
 * auth.ok WebSocket). Модульное состояние: в вкладке идёт одна попытка экзамена.
 */
import { parseServerDate } from "../lib/time";

let offsetMs = 0;
let synced = false;

/** Запоминает смещение по ответу сервера; `roundTripMs` уточняет оценку (середина запроса). */
export function syncServerClock(serverTime: string | null | undefined, localNow: number = Date.now(), roundTripMs = 0): boolean {
  if (!serverTime) return false;
  const server = parseServerDate(serverTime);
  if (Number.isNaN(server)) return false;
  offsetMs = server - (localNow - Math.max(0, roundTripMs) / 2);
  synced = true;
  return true;
}

export function isServerClockSynced(): boolean {
  return synced;
}

export function serverClockOffsetMs(): number {
  return offsetMs;
}

/** Текущее серверное время (epoch ms) по локальным часам и смещению. */
export function serverNow(localNow: number = Date.now()): number {
  return localNow + offsetMs;
}

/** Локальный момент (epoch ms) → ISO 8601 UTC по серверным часам. */
export function toServerIso(localMs: number): string {
  return new Date(localMs + offsetMs).toISOString();
}

/** Только для тестов. */
export function resetServerClock(): void {
  offsetMs = 0;
  synced = false;
}
