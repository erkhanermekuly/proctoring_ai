/** Заставка «две руки» (components/IntroSplash.tsx): один раз за сеанс вкладки, без reduced-motion. */
const SEEN_KEY = "proctoring.intro.seen";
let decision: boolean | null = null;

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/**
 * Решение принимается один раз на загрузку страницы и кэшируется: инициализатор состояния
 * React в StrictMode вызывается дважды, и второй вызов не должен «увидеть» уже выставленную метку.
 */
export function shouldPlayIntro(): boolean {
  if (decision !== null) return decision;
  if (typeof window === "undefined" || reducedMotion()) {
    decision = false;
    return decision;
  }
  try {
    decision = sessionStorage.getItem(SEEN_KEY) !== "1";
    sessionStorage.setItem(SEEN_KEY, "1");
  } catch {
    decision = true; /* хранилище недоступно — заставка один раз на загрузку страницы */
  }
  return decision;
}
