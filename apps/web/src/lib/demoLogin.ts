/**
 * «Быстрый вход» для демонстрационного стенда — выключен по умолчанию и включается только при
 * локальном запуске Vite переменными окружения (в коде паролей нет):
 *
 *   VITE_DEMO_LOGIN=true
 *   VITE_DEMO_ORGANIZATION=university                       (необязательно, по умолчанию university)
 *   VITE_DEMO_ACCOUNTS='[{"role":"STUDENT","email":"...","password":"..."}, ...]'
 *
 * Значения доступны в браузере на dev-сервере и видны любому, кто открыл страницу, поэтому включать
 * это можно только на демо-стенде с учётными записями без реальных данных, но не в production.
 * MFA и обязательная настройка учётной записи быстрым входом не обходятся.
 */
export interface DemoAccount {
  role: string;
  email: string;
  password: string;
}

const ROLE_ORDER = ["STUDENT", "TEACHER", "PROCTOR", "ADMINISTRATOR"];
// Экзаменационная комиссия равна проктору и в быстром входе не предлагается.
const HIDDEN_ROLES = new Set(["EXAM_COMMITTEE"]);

export function parseDemoAccounts(enabled: string | undefined, raw: string | undefined): DemoAccount[] {
  if (enabled !== "true" || !raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is DemoAccount =>
          typeof item === "object" &&
          item !== null &&
          typeof (item as DemoAccount).role === "string" &&
          typeof (item as DemoAccount).email === "string" &&
          typeof (item as DemoAccount).password === "string",
      )
      .map((item) => ({ ...item, role: item.role.toUpperCase() }))
      .filter((item) => !HIDDEN_ROLES.has(item.role))
      .sort((a, b) => rank(a.role) - rank(b.role));
  } catch {
    return [];
  }
}

function rank(role: string): number {
  const index = ROLE_ORDER.indexOf(role);
  return index === -1 ? ROLE_ORDER.length : index;
}

export const DEMO_ACCOUNTS: DemoAccount[] = import.meta.env.DEV
  ? parseDemoAccounts(import.meta.env.VITE_DEMO_LOGIN, import.meta.env.VITE_DEMO_ACCOUNTS)
  : [];
export const DEMO_ORGANIZATION: string = import.meta.env.VITE_DEMO_ORGANIZATION || "university";
