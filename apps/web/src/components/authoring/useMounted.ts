import { useEffect, useRef } from "react";

/** `ref.current` is false after unmount: async handlers must not set state then. */
export function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}
