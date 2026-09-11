/** Мелкие элементы интерфейса преподавателя поверх дизайн-системы: чипы фильтров, поиск, подсказки клавиш, панель черновика. */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { Alert } from '@/shared/ui/Alert';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { saveBlob } from './api';
import { fmtDateTime } from '@/shared/utils/format';

/** Чип-фильтр: компактный переключатель значения (тип вопроса, категория, сложность). */
export function Chip({ active, onClick, children, title }: { active: boolean; onClick: () => void; children: ReactNode; title?: string }) {
  return (
    <button type="button" className={`chip ${active ? 'chip--active' : ''}`} aria-pressed={active} onClick={onClick} title={title}>
      {children}
    </button>
  );
}

/** Поле поиска с иконкой и доступной подписью. */
export function SearchField({ id, label, value, onChange, placeholder, width = 280 }: { id: string; label: string; value: string; onChange: (v: string) => void; placeholder?: string; width?: number }) {
  return (
    <div className="row gap" style={{ position: 'relative' }}>
      <label className="sr-only" htmlFor={id}>
        {label}
      </label>
      <input id={id} type="search" value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder ?? label} style={{ maxWidth: width, minWidth: 180 }} />
    </div>
  );
}

/** Подсказка горячей клавиши. */
export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

/** Строка «мета» под заголовком карточки: иконка + значение. */
export function MetaItem({ icon, children, title }: { icon: IconName; children: ReactNode; title?: string }) {
  return (
    <span className="row gap-sm" title={title} style={{ gap: 4 }}>
      <Icon name={icon} size={14} />
      <span>{children}</span>
    </span>
  );
}

/** Индикатор несохранённых изменений и времени автосохранения черновика. */
export function UnsavedHint({ dirty, savedAt }: { dirty: boolean; savedAt: string | null }) {
  const { t } = useTranslation('teacher');
  if (!dirty && !savedAt) return null;
  return (
    <span className="row gap wrap small">
      {dirty && <Badge tone="warning">{t('draft.unsaved')}</Badge>}
      {savedAt && <span className="muted">{t('draft.savedAt', { at: fmtDateTime(savedAt) })}</span>}
    </span>
  );
}

/** Предложение восстановить черновик, найденный в браузере. */
export function DraftBanner({ savedAt, onRestore, onDiscard }: { savedAt: string; onRestore: () => void; onDiscard: () => void }) {
  const { t } = useTranslation('teacher');
  return (
    <Alert kind="info" title={t('draft.found', { at: fmtDateTime(savedAt) })}>
      <span className="row gap wrap">
        <Button size="sm" variant="primary" icon="refresh" onClick={onRestore}>
          {t('draft.restore')}
        </Button>
        <Button size="sm" icon="trash" onClick={onDiscard}>
          {t('draft.discard')}
        </Button>
      </span>
    </Alert>
  );
}

/** Панель массовых действий над выбранными строками. */
export function BulkBar({ count, children, onClear }: { count: number; children: ReactNode; onClear: () => void }) {
  const { t } = useTranslation('teacher');
  if (count === 0) return null;
  return (
    <div className="row gap wrap between" style={{ padding: 'var(--s-2) var(--s-3)', background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 'var(--r-md)' }}>
      <strong className="small">{t('bulk.selected', { n: count })}</strong>
      <span className="row gap wrap">
        {children}
        <Button size="sm" variant="ghost" onClick={onClear}>
          {t('bulk.clear')}
        </Button>
      </span>
    </div>
  );
}

/** Экспорт произвольных строк в CSV на стороне браузера (для «экспорта выбранных»). */
export function exportCsv(rows: Record<string, unknown>[], columns: { key: string; title: string }[], filename: string): void {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = columns.map((c) => esc(c.title)).join(';');
  const body = rows.map((r) => columns.map((c) => esc(r[c.key])).join(';')).join('\n');
  saveBlob(new Blob([`\ufeff${head}\n${body}`], { type: 'text/csv;charset=utf-8' }), filename);
}
