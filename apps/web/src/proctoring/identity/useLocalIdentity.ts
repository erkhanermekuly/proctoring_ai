import { useCallback, useEffect, useRef } from "react";

import { LocalIdentity } from "./localIdentity";

/**
 * Воркер локальной сверки на время жизни экрана: создаётся при первом обращении, а при уходе с
 * экрана завершается — расшифрованный шаблон и временные признаки лица освобождаются.
 */
export function useLocalIdentity(): () => LocalIdentity {
  const ref = useRef<LocalIdentity | null>(null);
  useEffect(
    () => () => {
      ref.current?.stop();
      ref.current = null;
    },
    [],
  );
  return useCallback(() => (ref.current ??= new LocalIdentity()), []);
}
