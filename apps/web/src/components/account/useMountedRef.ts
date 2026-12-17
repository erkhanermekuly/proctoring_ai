import { useEffect, useRef } from "react";

/** `ref.current === false` after unmount: async handlers must not set state then. */
export function useMountedRef() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}
