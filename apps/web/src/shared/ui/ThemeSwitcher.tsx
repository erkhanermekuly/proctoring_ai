/** Переключатель темы: системная, светлая, тёмная и режим повышенного контраста (ТЗ §27). */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from './Icon';

export type ThemeMode = 'system' | 'light' | 'dark' | 'contrast';
const KEY = 'proctoring.theme';
const MODES: { value: ThemeMode; icon: IconName }[] = [
  { value: 'system', icon: 'monitor' },
  { value: 'light', icon: 'sun' },
  { value: 'dark', icon: 'moon' },
  { value: 'contrast', icon: 'contrast' },
];

export function readTheme(): ThemeMode {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' || v === 'contrast' ? v : 'system';
  } catch {
    return 'system';
  }
}

export function applyTheme(mode: ThemeMode): void {
  const root = document.documentElement;
  if (mode === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', mode);
  try {
    localStorage.setItem(KEY, mode);
  } catch {
    /* приватный режим */
  }
}

export function ThemeSwitcher({ compact }: { compact?: boolean }) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<ThemeMode>(readTheme);
  useEffect(() => {
    applyTheme(mode);
  }, [mode]);
  return (
    <div className="segmented" role="group" aria-label={t('common.theme')}>
      {MODES.map((m) => (
        <button
          key={m.value}
          type="button"
          className="segmented__item"
          aria-pressed={mode === m.value}
          onClick={() => setMode(m.value)}
          title={t(`common.theme${m.value[0]!.toUpperCase()}${m.value.slice(1)}`, { defaultValue: m.value })}
        >
          <Icon name={m.icon} size={15} />
          {!compact && <span className="sr-only">{t(`common.theme${m.value[0]!.toUpperCase()}${m.value.slice(1)}`, { defaultValue: m.value })}</span>}
        </button>
      ))}
    </div>
  );
}
