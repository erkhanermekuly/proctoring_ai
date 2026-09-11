/**
 * Мелкие элементы интерфейса администратора поверх дизайн-системы:
 * фильтры-чипы, аватар, копирование, подтверждение опасного действия,
 * поля с единицами измерения, переключатели детекторов, diff аудита, полосы вклада сигналов.
 */
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Modal } from '@/shared/ui/Modal';
import { Button } from '@/shared/ui/Button';
import { Icon, type IconName } from '@/shared/ui/Icon';
import { Alert } from '@/shared/ui/Alert';
import { useCopy } from './hooks';

/** Фильтр-чипы: один выбранный вариант, доступен с клавиатуры. */
export function Chips<T extends string>({ options, value, onChange, ariaLabel }: { options: { value: T; label: ReactNode; count?: number }[]; value: T; onChange: (v: T) => void; ariaLabel: string }) {
  return (
    <div className="row gap-sm wrap" role="group" aria-label={ariaLabel}>
      {options.map((o) => (
        <button key={o.value} type="button" className={`chip ${value === o.value ? 'chip--active' : ''}`} aria-pressed={value === o.value} onClick={() => onChange(o.value)}>
          {o.label}
          {o.count !== undefined && <span className="muted">{o.count}</span>}
        </button>
      ))}
    </div>
  );
}

const INITIALS = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

export function Avatar({ name, size = 34 }: { name: string; size?: number }) {
  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: size < 30 ? 11 : undefined }} aria-hidden="true">
      {INITIALS(name) || '—'}
    </span>
  );
}

/** Кнопка копирования значения в буфер обмена. */
export function CopyButton({ value, label }: { value: string; label: string }) {
  const copy = useCopy();
  return (
    <button type="button" className="icon-btn" onClick={() => void copy(value, label)} aria-label={label} title={label}>
      <Icon name="report" size={15} />
    </button>
  );
}

/** Значение с моноширинным шрифтом и копированием (ID, ключи, URL). */
export function CopyValue({ value, label, short }: { value: string; label: string; short?: boolean }) {
  return (
    <span className="row gap-sm" style={{ display: 'inline-flex' }}>
      <code className="small" title={value}>{short ? `${value.slice(0, 8)}…` : value}</code>
      <CopyButton value={value} label={label} />
    </span>
  );
}

/** Подтверждение опасного действия с явным описанием последствий. */
export function Confirm({ open, title, description, confirmLabel, tone = 'danger', busy, onConfirm, onClose }: { open: boolean; title: string; description: ReactNode; confirmLabel: string; tone?: 'danger' | 'primary'; busy?: boolean; onConfirm: () => void; onClose: () => void }) {
  const { t } = useTranslation(['admin', 'common']);
  return (
    <Modal
      open={open}
      title={title}
      onClose={onClose}
      size="sm"
      footer={
        <div className="row gap end">
          <Button onClick={onClose}>{t('common:common.cancel')}</Button>
          <Button variant={tone === 'danger' ? 'danger' : 'primary'} loading={busy} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      }
    >
      <div className="stack">{typeof description === 'string' ? <p style={{ margin: 0 }}>{description}</p> : description}</div>
    </Modal>
  );
}

/** Числовое поле с единицей измерения, допустимым диапазоном и валидацией. */
export function NumField({ id, label, value, onChange, min, max, step = 1, unit, hint, error, disabled }: { id: string; label: string; value: number | undefined; onChange: (v: number | undefined) => void; min?: number; max?: number; step?: number; unit?: string; hint?: string; error?: string | null; disabled?: boolean }) {
  return (
    <div className={`field ${error ? 'field--error' : ''}`}>
      <label htmlFor={id} className="field__label">
        {label}
        {unit && <span className="muted"> · {unit}</span>}
      </label>
      <input
        id={id}
        type="number"
        inputMode="decimal"
        value={value ?? ''}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        aria-invalid={error ? true : undefined}
        onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
      />
      {hint && !error && <div className="field__hint">{hint}</div>}
      {error && (
        <div className="field__error" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

/** Переключатель с заголовком и пояснением (детекторы, флаги политики). */
export function Toggle({ checked, onChange, title, description, disabled, icon }: { checked: boolean; onChange: (v: boolean) => void; title: ReactNode; description?: ReactNode; disabled?: boolean; icon?: IconName }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="flex-1">
        <span className="row gap-sm">
          {icon && <Icon name={icon} size={15} />}
          <strong>{title}</strong>
        </span>
        {description && <span className="muted small" style={{ display: 'block' }}>{description}</span>}
      </span>
    </label>
  );
}

const fmtVal = (v: unknown): string => {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'string') return v;
  if (typeof v === 'boolean') return v ? '✓' : '✗';
  if (typeof v === 'number') return String(v);
  return JSON.stringify(v);
};

/** Читаемое сравнение old/new значений записи аудита (ТЗ §22). */
export function DiffTable({ oldValues, newValues }: { oldValues: Record<string, unknown> | null; newValues: Record<string, unknown> | null }) {
  const { t } = useTranslation(['admin', 'common']);
  const keys = Array.from(new Set([...Object.keys(oldValues ?? {}), ...Object.keys(newValues ?? {})])).sort();
  if (keys.length === 0) return <p className="muted small">{t('audit.noChanges')}</p>;
  return (
    <div className="table-wrap">
      <table className="table small">
        <caption className="sr-only">{t('audit.diff')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('audit.field')}</th>
            <th scope="col">{t('audit.old')}</th>
            <th scope="col">{t('audit.new')}</th>
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => {
            const before = fmtVal(oldValues?.[k]);
            const after = fmtVal(newValues?.[k]);
            return (
              <tr key={k}>
                <td className="mono">{k}</td>
                <td className={before === after ? 'muted' : undefined}>{before}</td>
                <td className={before === after ? 'muted' : undefined}>
                  {before === after ? after : <strong>{after}</strong>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Горизонтальные полосы: вклад сигналов, глубина очередей и т. п. */
export function Bars({ items, ariaLabel, format }: { items: { label: string; value: number; tone?: 'primary' | 'warning' | 'danger' | 'technical' }[]; ariaLabel: string; format?: (v: number) => string }) {
  const { t } = useTranslation(['admin', 'common']);
  if (items.length === 0) return <p className="muted small">{t('common:common.empty')}</p>;
  const max = Math.max(...items.map((i) => i.value), 0.0001);
  const fmt = format ?? ((v: number) => v.toFixed(3));
  return (
    <ul className="stack stack--tight" style={{ listStyle: 'none', margin: 0, padding: 0 }} aria-label={ariaLabel}>
      {items.map((i) => (
        <li key={i.label}>
          <div className="row between gap-sm">
            <span className="small">{i.label}</span>
            <span className="small mono">{fmt(i.value)}</span>
          </div>
          <div className="progress">
            <div
              className="progress__fill"
              style={{
                width: `${Math.max(2, (i.value / max) * 100)}%`,
                background: i.tone === 'danger' ? 'var(--danger)' : i.tone === 'warning' ? 'var(--warning)' : i.tone === 'technical' ? 'var(--technical)' : 'var(--primary)',
              }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Индикатор несохранённых изменений. */
export function DirtyHint({ dirty }: { dirty: boolean }) {
  const { t } = useTranslation('admin');
  if (!dirty) return null;
  return <Alert kind="warning" title={t('common.unsaved')}>{t('common.unsavedHint')}</Alert>;
}
