/**
 * Вход по ссылке LMS (MOOC): `https://<прокторинг>/#lms_launch=<одноразовый токен>`.
 *
 * Токен во фрагменте адреса не уходит на сервер при загрузке страницы и не попадает в журналы
 * и Referer; приложение забирает его до первой отрисовки и сразу убирает из адресной строки,
 * затем меняет на сессию (`auth.launch`). Куда вести студента (назначение) и куда вернуть
 * после экзамена (`return_url`, сервер проверил его origin) — в sessionStorage вкладки.
 */

const PARAM = "lms_launch";
const INTENT_KEY = "proctoring.lmsLaunch";

export interface LmsIntent {
  /** Назначение, которое открыть сразу после входа (сбрасывается после открытия). */
  assignmentId: string | null;
  /** Адрес возврата в LMS: кнопка «Вернуться в курс» на экране результата. */
  returnUrl: string | null;
}

/** Токен из `#lms_launch=…` (адрес очищается); null — обычная загрузка. */
export function takeLaunchToken(): string | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash.replace(/^#/, "");
  if (!hash) return null;
  const params = new URLSearchParams(hash);
  const token = params.get(PARAM);
  if (!token) return null;
  params.delete(PARAM);
  const rest = params.toString();
  const url = `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ""}`;
  window.history.replaceState(window.history.state, "", url);
  return token;
}

function safeReturnUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function saveLmsIntent(intent: LmsIntent): void {
  try {
    sessionStorage.setItem(INTENT_KEY, JSON.stringify(intent));
  } catch {
    /* storage unavailable: the student opens the exam from the list */
  }
}

export function lmsIntent(): LmsIntent | null {
  try {
    const raw = sessionStorage.getItem(INTENT_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Record<string, unknown>;
    return {
      assignmentId: typeof value.assignmentId === "string" ? value.assignmentId : null,
      returnUrl: safeReturnUrl(value.returnUrl),
    };
  } catch {
    return null;
  }
}

/** Назначение из ссылки — один раз (повторное открытие списка его уже не откроет). */
export function consumeLmsAssignment(): string | null {
  const intent = lmsIntent();
  if (!intent?.assignmentId) return null;
  saveLmsIntent({ ...intent, assignmentId: null });
  return intent.assignmentId;
}

export function lmsReturnUrl(): string | null {
  return lmsIntent()?.returnUrl ?? null;
}
