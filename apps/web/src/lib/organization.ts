/**
 * Организация, в которую входят со страницы входа. Задаётся при сборке фронтенда:
 *
 *   VITE_ORGANIZATION=university   (по умолчанию)
 *
 * Пока она задана, поля «Организация» на странице входа нет — университет один, и пользователь
 * вводит только логин и пароль. Пустое значение (VITE_ORGANIZATION=) возвращает поле выбора
 * организации — для установки, где на одном сервере несколько организаций.
 */
export function fixedOrganization(raw: string | undefined): string {
  return (raw ?? "university").trim();
}

export const FIXED_ORGANIZATION: string = fixedOrganization(import.meta.env.VITE_ORGANIZATION);
