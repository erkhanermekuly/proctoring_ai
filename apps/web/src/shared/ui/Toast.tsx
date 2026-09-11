/**
 * Центр уведомлений: короткие сообщения о результате действия (сохранено, отправлено, ошибка).
 * Формулировки нейтральные (ТЗ §27), сообщения дублируются в aria-live для screen reader.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export type ToastKind = 'info' | 'success' | 'warning' | 'error';
export interface ToastItem { id: string; kind: ToastKind; title: string; text?: string; timeout?: number }

interface ToastApi {
  push: (t: Omit<ToastItem, 'id'>) => string;
  success: (title: string, text?: string) => string;
  error: (title: string, text?: string) => string;
  info: (title: string, text?: string) => string;
  warning: (title: string, text?: string) => string;
  dismiss: (id: string) => void;
}

const Ctx = createContext<ToastApi | null>(null);
const ICONS: Record<ToastKind, IconName> = { info: 'info', success: 'success', warning: 'warning', error: 'error' };

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const dismiss = useCallback((id: string) => setItems((list) => list.filter((x) => x.id !== id)), []);
  const push = useCallback((t: Omit<ToastItem, 'id'>) => {
    const id = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    setItems((list) => [...list.slice(-4), { ...t, id }]);
    return id;
  }, []);
  const api = useMemo<ToastApi>(
    () => ({
      push,
      dismiss,
      success: (title, text) => push({ kind: 'success', title, text, timeout: 4000 }),
      error: (title, text) => push({ kind: 'error', title, text, timeout: 8000 }),
      info: (title, text) => push({ kind: 'info', title, text, timeout: 5000 }),
      warning: (title, text) => push({ kind: 'warning', title, text, timeout: 7000 }),
    }),
    [push, dismiss],
  );
  return (
    <Ctx.Provider value={api}>
      {children}
      <div className="toast-stack" aria-live="polite" aria-atomic="false">
        {items.map((t) => (
          <ToastView key={t.id} item={t} onDismiss={dismiss} />
        ))}
      </div>
    </Ctx.Provider>
  );
}

function ToastView({ item, onDismiss }: { item: ToastItem; onDismiss: (id: string) => void }) {
  useEffect(() => {
    if (!item.timeout) return;
    const id = setTimeout(() => onDismiss(item.id), item.timeout);
    return () => clearTimeout(id);
  }, [item, onDismiss]);
  return (
    <div className={`toast toast--${item.kind}`} role={item.kind === 'error' ? 'alert' : 'status'}>
      <Icon name={ICONS[item.kind]} className="toast__icon" />
      <div className="toast__body">
        <div className="toast__title">{item.title}</div>
        {item.text && <div className="toast__text">{item.text}</div>}
      </div>
      <button type="button" className="alert__close" onClick={() => onDismiss(item.id)} aria-label="×">
        ×
      </button>
    </div>
  );
}

/** Хук уведомлений. Вне провайдера возвращает no-op — компоненты можно тестировать изолированно. */
export function useToast(): ToastApi {
  const ctx = useContext(Ctx);
  const noop = useMemo<ToastApi>(
    () => ({ push: () => '', success: () => '', error: () => '', info: () => '', warning: () => '', dismiss: () => undefined }),
    [],
  );
  return ctx ?? noop;
}
