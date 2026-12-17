/**
 * Кто из проверяющих сейчас смотрит попытку (WS `proctor.watching {viewer_id, viewer_name,
 * active}`): экран разбора шлёт heartbeat каждые 15 с; без него наблюдатель исчезает через
 * `PRESENCE_TTL_MS` (вкладка закрыта, сообщение потерялось при переподключении).
 */
export const PRESENCE_TTL_MS = 45_000;

export interface Watcher {
  name: string;
  seenAt: number;
}

export type PresenceMap = ReadonlyMap<string, Watcher>;

export function applyPresence(current: PresenceMap, payload: unknown, now: number): PresenceMap {
  if (!payload || typeof payload !== "object") return current;
  const { viewer_id: id, viewer_name: name, active } = payload as Record<string, unknown>;
  if (typeof id !== "string" || !id) return current;
  const next = new Map(current);
  if (active === false) {
    if (!next.delete(id)) return current;
    return next;
  }
  next.set(id, { name: typeof name === "string" ? name.trim() : "", seenAt: now });
  return next;
}

export function prunePresence(current: PresenceMap, now: number, ttlMs = PRESENCE_TTL_MS): PresenceMap {
  const next = new Map([...current].filter(([, item]) => now - item.seenAt <= ttlMs));
  return next.size === current.size ? current : next;
}
