/** Порядок lifecycle сессии (ТЗ §35). Сообщения WebSocket могут приходить с задержкой/не по порядку:
 * устаревший статус не должен откатывать состояние клиента. */
const RANK: Record<string, number> = { CREATED: 0, SYSTEM_CHECK: 1, IDENTITY_CHECK: 2, READY: 3, IN_PROGRESS: 4, TEMP_OFFLINE: 4, SUBMITTING: 5, COMPLETED: 6, TERMINATED: 6 };

export function isNewerOrSameStatus(current: string, next: string): boolean {
  return (RANK[next] ?? 0) >= (RANK[current] ?? 0);
}

export function mergeStatus(current: string, next: string): string {
  return isNewerOrSameStatus(current, next) ? next : current;
}
