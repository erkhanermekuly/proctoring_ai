/**
 * Командная палитра (Ctrl/⌘+K): быстрый переход между разделами и действия без мыши.
 * Список команд формируется по правам пользователя — в палитре нет того, чего нет в навигации (ТЗ §4).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from './Icon';

export interface Command {
  id: string;
  label: string;
  group: string;
  icon?: IconName;
  keywords?: string;
  run: () => void;
}

export function CommandPalette({ commands, open, onClose }: { commands: Command[]; open: boolean; onClose: () => void }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((c) => `${c.label} ${c.group} ${c.keywords ?? ''}`.toLowerCase().includes(q));
  }, [commands, query]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setIndex(0);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  useEffect(() => setIndex(0), [query]);

  if (!open) return null;

  const groups = filtered.reduce<Record<string, Command[]>>((acc, c) => {
    (acc[c.group] ??= []).push(c);
    return acc;
  }, {});
  let flat = 0;

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIndex((i) => (i + 1) % Math.max(1, filtered.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex((i) => (i - 1 + filtered.length) % Math.max(1, filtered.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const cmd = filtered[index];
      if (cmd) {
        onClose();
        cmd.run();
      }
    }
  }

  return (
    <div className="cmdk-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cmdk" role="dialog" aria-modal="true" aria-label={t('cmdk.title')}>
        <input
          ref={inputRef}
          className="cmdk__input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t('cmdk.placeholder')}
          aria-label={t('cmdk.placeholder')}
          role="combobox"
          aria-expanded="true"
          aria-controls="cmdk-list"
          aria-activedescendant={filtered[index] ? `cmdk-${filtered[index]!.id}` : undefined}
        />
        <ul className="cmdk__list" id="cmdk-list" role="listbox" aria-label={t('cmdk.title')}>
          {filtered.length === 0 && <li className="cmdk__group">{t('cmdk.empty')}</li>}
          {Object.entries(groups).map(([group, items]) => (
            <li key={group}>
              <div className="cmdk__group">{group}</div>
              <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
                {items.map((c) => {
                  const i = flat++;
                  return (
                    <li key={c.id}>
                      <button
                        id={`cmdk-${c.id}`}
                        type="button"
                        role="option"
                        aria-selected={i === index}
                        className="cmdk__item"
                        onMouseEnter={() => setIndex(i)}
                        onClick={() => {
                          onClose();
                          c.run();
                        }}
                      >
                        {c.icon && <Icon name={c.icon} size={17} className="cmdk__item-icon" />}
                        <span className="flex-1">{c.label}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>
        <div className="cmdk__foot">
          <span><span className="kbd">↑</span> <span className="kbd">↓</span> {t('cmdk.navigate')}</span>
          <span><span className="kbd">Enter</span> {t('cmdk.open')}</span>
          <span><span className="kbd">Esc</span> {t('cmdk.close')}</span>
        </div>
      </div>
    </div>
  );
}

/** Глобальная горячая клавиша Ctrl/⌘+K. */
export function useCommandPalette(): { open: boolean; setOpen: (v: boolean) => void } {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  return { open, setOpen };
}
