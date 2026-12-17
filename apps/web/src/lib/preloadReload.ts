/**
 * Перезагрузка после выката новой сборки. Хэшированные чанки прежней сборки исчезают с
 * сервера, и открытая вкладка при переходе на ещё не загруженный экран получает 404 (Vite
 * сообщает об этом событием `vite:preloadError`). Вместо экрана ошибки страница
 * перезагружается и получает актуальный index.html. Защита от зацикливания: не чаще одного
 * раза в `RETRY_WINDOW_MS`; без рабочего sessionStorage перезагрузка не делается, ошибка
 * показывается как обычно.
 */
export const PRELOAD_RELOAD_KEY = "proctoring.preload-reload";
export const RETRY_WINDOW_MS = 60_000;

export interface PreloadReloadDeps {
  now: () => number;
  reload: () => void;
  storage: Pick<Storage, "getItem" | "setItem"> | null;
}

/** true — перезагрузка запущена и событие погашено; false — ошибка идёт обычным путём. */
export function handlePreloadError(event: { preventDefault(): void }, deps: PreloadReloadDeps): boolean {
  if (!deps.storage) return false;
  const now = deps.now();
  try {
    const last = Number(deps.storage.getItem(PRELOAD_RELOAD_KEY));
    if (Number.isFinite(last) && last > 0 && now - last < RETRY_WINDOW_MS) return false;
    deps.storage.setItem(PRELOAD_RELOAD_KEY, String(now));
  } catch {
    return false;
  }
  event.preventDefault();
  deps.reload();
  return true;
}

function safeSessionStorage(win: Window): PreloadReloadDeps["storage"] {
  try {
    return win.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function installPreloadReload(win: Window = window): void {
  win.addEventListener("vite:preloadError", (event) => {
    handlePreloadError(event, {
      now: () => Date.now(),
      reload: () => win.location.reload(),
      storage: safeSessionStorage(win),
    });
  });
}
