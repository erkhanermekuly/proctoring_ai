import { createContext, useContext, useEffect } from "react";

/**
 * «Режим экзамена»: пока сессия студента идёт (IN_PROGRESS/TEMP_OFFLINE), навигация и выход
 * заблокированы, а закрытие вкладки требует подтверждения (см. ExamModeProvider).
 */
export interface ExamModeValue {
  active: boolean;
  setActive: (active: boolean) => void;
  /** Полноэкранная раскладка без бокового меню: проверка перед экзаменом и сама попытка. */
  immersive: boolean;
  setImmersive: (immersive: boolean) => void;
}

export const ExamModeContext = createContext<ExamModeValue>({
  active: false,
  setActive: () => undefined,
  immersive: false,
  setImmersive: () => undefined,
});

export function useExamMode(): ExamModeValue {
  return useContext(ExamModeContext);
}

/** Включает режим экзамена, пока `active` истинно, и выключает при размонтировании. */
export function useExamModeWhile(active: boolean): void {
  const { setActive } = useExamMode();
  useEffect(() => {
    setActive(active);
    return () => setActive(false);
  }, [active, setActive]);
}

/** Полноэкранная раскладка, пока компонент смонтирован (шаги попытки студента). */
export function useImmersiveWhile(immersive: boolean): void {
  const { setImmersive } = useExamMode();
  useEffect(() => {
    setImmersive(immersive);
    return () => setImmersive(false);
  }, [immersive, setImmersive]);
}
