import { createContext, useContext } from "react";

/**
 * Переход между разделами оболочки с параметрами (например, «Мониторинг» → «Разбор сессий»
 * конкретной попытки). App.tsx хранит текущий раздел и параметры и оборачивает страницы в
 * провайдер; параметры сбрасываются при обычном переходе по меню.
 */
export interface NavigationParams {
  sessionId?: string;
  examId?: string;
}

export interface NavigationValue {
  view: string;
  params: NavigationParams;
  navigate: (view: string, params?: NavigationParams) => void;
}

export const NavigationContext = createContext<NavigationValue>({
  view: "overview",
  params: {},
  navigate: () => undefined,
});

export function useNavigation(): NavigationValue {
  return useContext(NavigationContext);
}
