import { describe, expect, it, vi } from "vitest";

import { handlePreloadError, PRELOAD_RELOAD_KEY, RETRY_WINDOW_MS } from "./preloadReload";

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    data,
  };
}

function fire(deps: Partial<Parameters<typeof handlePreloadError>[1]> & { storage: ReturnType<typeof memoryStorage> | null }) {
  const event = { preventDefault: vi.fn() };
  const reload = vi.fn();
  const handled = handlePreloadError(event, { now: () => 1_000_000, reload, ...deps });
  return { handled, event, reload };
}

describe("handlePreloadError", () => {
  it("перезагружает страницу при первом сбое загрузки чанка и запоминает время", () => {
    const storage = memoryStorage();
    const { handled, event, reload } = fire({ storage });
    expect(handled).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(reload).toHaveBeenCalledOnce();
    expect(storage.data.get(PRELOAD_RELOAD_KEY)).toBe("1000000");
  });

  it("не зацикливается: повторный сбой в течение окна показывает обычную ошибку", () => {
    const storage = memoryStorage({ [PRELOAD_RELOAD_KEY]: String(1_000_000 - RETRY_WINDOW_MS + 1) });
    const { handled, event, reload } = fire({ storage });
    expect(handled).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("после окна (следующий выкат) перезагружает снова", () => {
    const storage = memoryStorage({ [PRELOAD_RELOAD_KEY]: String(1_000_000 - RETRY_WINDOW_MS) });
    expect(fire({ storage }).handled).toBe(true);
  });

  it("мусор в хранилище не мешает перезагрузке", () => {
    expect(fire({ storage: memoryStorage({ [PRELOAD_RELOAD_KEY]: "later" }) }).handled).toBe(true);
  });

  it("без sessionStorage или при ошибке записи не перезагружает", () => {
    expect(fire({ storage: null }).handled).toBe(false);
    const broken = memoryStorage();
    broken.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const { handled, reload } = fire({ storage: broken });
    expect(handled).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
