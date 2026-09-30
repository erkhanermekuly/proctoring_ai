import { createContext, useContext } from "react";

import type { User } from "../api";
import { can, type Permission } from "./permissions";

/**
 * Вошедший пользователь для страниц внутри оболочки (App.tsx оборачивает её содержимое в
 * `CurrentUserContext.Provider`), чтобы страницы проверяли права без передачи `user` по
 * цепочке props. Вне провайдера (форма входа) — `null`. Проверки в интерфейсе — только
 * подсказка: границей доверия остаётся сервер.
 */
export const CurrentUserContext = createContext<User | null>(null);

export function useCurrentUser(): User | null {
  return useContext(CurrentUserContext);
}

/** Есть ли у вошедшего пользователя хотя бы одно из прав. */
export function useCan(...codes: Permission[]): boolean {
  return can(useContext(CurrentUserContext), ...codes);
}
