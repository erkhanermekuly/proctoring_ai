/**
 * Хуки раздела преподавателя: черновики форм в localStorage, предупреждение о несохранённых
 * изменениях и хранение фильтров в URL (ссылку на отфильтрованный список можно передать коллеге).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';

const PREFIX = 'proctoring.teacher.draft.';

interface Stored<T> { value: T; savedAt: string }

function load<T>(key: string): Stored<T> | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Stored<T>;
    return parsed && typeof parsed === 'object' && 'value' in parsed ? parsed : null;
  } catch {
    return null;
  }
}

export interface DraftApi<T> {
  /** Черновик, найденный при открытии формы (null — черновика нет или его уже применили/сбросили). */
  pending: Stored<T> | null;
  /** Момент последнего автосохранения текущей формы. */
  savedAt: string | null;
  /** Убрать предложение восстановить, оставив автосохранение включённым. */
  dismiss: () => void;
  /** Полностью удалить черновик (кнопка «Сбросить черновик» и успешное сохранение формы). */
  clear: () => void;
}

/**
 * Автосохранение черновика формы в localStorage (ТЗ §8: работа преподавателя не должна теряться
 * при закрытии вкладки). Сохраняет только при наличии изменений, с задержкой.
 */
export function useDraft<T>(key: string, current: T, dirty: boolean, enabled = true): DraftApi<T> {
  const storageKey = PREFIX + key;
  const [pending, setPending] = useState<Stored<T> | null>(() => (enabled ? load<T>(storageKey) : null));
  const [savedAt, setSavedAt] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled || !dirty) return;
    const id = setTimeout(() => {
      const at = new Date().toISOString();
      try {
        localStorage.setItem(storageKey, JSON.stringify({ value: current, savedAt: at }));
        setSavedAt(at);
      } catch {
        /* переполнение хранилища или приватный режим — автосохранение просто не работает */
      }
    }, 700);
    return () => clearTimeout(id);
  }, [storageKey, current, dirty, enabled]);
  const clear = useCallback(() => {
    try {
      localStorage.removeItem(storageKey);
    } catch {
      /* хранилище недоступно */
    }
    setPending(null);
    setSavedAt(null);
  }, [storageKey]);
  const dismiss = useCallback(() => setPending(null), []);
  return { pending, savedAt, dismiss, clear };
}

/** Предупреждение браузера при уходе со страницы с несохранёнными изменениями. */
export function useUnsavedWarning(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: Event) => {
      e.preventDefault();
      // Устаревшее, но всё ещё требуемое частью браузеров поле для показа стандартного предупреждения.
      (e as unknown as { returnValue: string }).returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);
}

/**
 * Фильтры страницы в query-параметрах: значения по умолчанию в URL не пишутся,
 * поэтому ссылка остаётся короткой и воспроизводимой.
 */
export function useUrlFilters<T extends Record<string, string>>(defaults: T): [T, (patch: Partial<T>) => void] {
  const [params, setParams] = useSearchParams();
  const defaultsRef = useRef(defaults);
  const value = useMemo(() => {
    const out = { ...defaultsRef.current };
    (Object.keys(defaultsRef.current) as (keyof T)[]).forEach((k) => {
      const v = params.get(String(k));
      if (v !== null) out[k] = v as T[keyof T];
    });
    return out;
  }, [params]);
  const set = useCallback(
    (patch: Partial<T>) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          Object.entries(patch).forEach(([k, v]) => {
            const s = v === undefined || v === null ? '' : String(v);
            if (!s || s === defaultsRef.current[k]) next.delete(k);
            else next.set(k, s);
          });
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );
  return [value, set];
}

/** Множество выбранных строк для массовых действий в таблицах. */
export function useSelection(): {
  selected: Set<string>;
  toggle: (id: string, on: boolean) => void;
  setAll: (ids: string[], on: boolean) => void;
  clear: () => void;
} {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const toggle = useCallback((id: string, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const setAll = useCallback((ids: string[], on: boolean) => setSelected(on ? new Set(ids) : new Set()), []);
  const clear = useCallback(() => setSelected(new Set()), []);
  return { selected, toggle, setAll, clear };
}
