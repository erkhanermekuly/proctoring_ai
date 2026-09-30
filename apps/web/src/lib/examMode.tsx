import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { ExamModeContext } from "./examModeContext";

/** Провайдер режима экзамена; при активном режиме закрытие вкладки требует подтверждения. */
export function ExamModeProvider({ children }: { children: ReactNode }) {
  const [active, setActiveState] = useState(false);
  const [immersive, setImmersiveState] = useState(false);
  const setActive = useCallback((next: boolean) => setActiveState(next), []);
  const setImmersive = useCallback((next: boolean) => setImmersiveState(next), []);

  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      // Для старых браузеров: текст не показывается, но наличие returnValue включает диалог.
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);

  const value = useMemo(() => ({ active, setActive, immersive, setImmersive }), [active, setActive, immersive, setImmersive]);
  return <ExamModeContext.Provider value={value}>{children}</ExamModeContext.Provider>;
}
