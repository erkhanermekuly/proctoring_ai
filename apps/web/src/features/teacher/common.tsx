/** Общие мелкие помощники интерфейса преподавателя. */
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '@/shared/api/client';
import { useAuth } from '@/app/auth/store';
import { Alert } from '@/shared/ui/Alert';
import { Button } from '@/shared/ui/Button';
import { Modal } from '@/shared/ui/Modal';
import { errorMessage } from '@/shared/utils/format';

/** Ошибка API в нейтральной формулировке + correlation id (ТЗ §18 единый формат ошибок). */
export function ErrorAlert({ error, onClose }: { error: unknown; onClose?: () => void }) {
  const { t } = useTranslation('common');
  if (!error) return null;
  const e = error instanceof ApiError ? error : null;
  const details = e?.details;
  return (
    <Alert kind="error" title={errorMessage(error, t('errors.generic'))} onClose={onClose}>
      {details !== undefined && details !== null && <code className="small">{typeof details === 'string' ? details : JSON.stringify(details).slice(0, 300)}</code>}
      {e?.correlationId && <div className="small muted">{t('errors.correlation', { id: e.correlationId })}</div>}
    </Alert>
  );
}

/** Проверка права на клиенте — только для скрытия кнопок; граница доверия — backend (ТЗ §4). */
export function useHas(): (...perms: string[]) => boolean {
  return useAuth((s) => s.has);
}

export function Checkbox({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; hint?: ReactNode; disabled?: boolean }) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        {hint && <div className="small muted">{hint}</div>}
      </span>
    </label>
  );
}

/** Диалог подтверждения (удаление/архивация/публикация). */
export function ConfirmDialog({ open, title, text, onConfirm, onClose, danger }: { open: boolean; title: string; text?: ReactNode; onConfirm: () => Promise<void> | void; onClose: () => void; danger?: boolean }) {
  const { t } = useTranslation('common');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function go() {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      onClose();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open={open}
      title={title}
      onClose={onClose}
      size="sm"
      footer={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant={danger ? 'danger' : 'primary'} loading={busy} onClick={go}>
            {t('common.confirm')}
          </Button>
        </>
      }
    >
      {text && <p>{text}</p>}
      <ErrorAlert error={error} />
    </Modal>
  );
}

/** ISO → значение для <input type="datetime-local"> (локальное время) и обратно. */
export function toLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function fromLocalInput(v: string): string | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
export function lines(v: string): string[] {
  return v.split('\n').map((s) => s.trim()).filter(Boolean);
}
export function numOrNull(v: string): number | null {
  if (v.trim() === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
export function fmtScore(score: number | null | undefined, max: number | null | undefined): string {
  if (score === null || score === undefined) return '—';
  return max ? `${score} / ${max}` : String(score);
}
export function short(id: string | null | undefined): string {
  return id ? `${id.slice(0, 8)}…` : '—';
}
/** Метка типа события/сигнала из общего каталога (ТЗ §34); неизвестные — как есть. */
export function eventLabel(t: (k: string, o?: Record<string, unknown>) => string, type: string | null | undefined): string {
  if (!type) return '—';
  const key = type.toUpperCase();
  const alias: Record<string, string> = { PHONE: 'PHONE_DETECTED', BOOK_PAPER: 'BOOK_PAPER_DETECTED', SECOND_DEVICE: 'SECOND_DEVICE_DETECTED', HEADPHONES: 'HEADPHONES_DETECTED' };
  return t(`common:events.${alias[key] ?? key}`, { defaultValue: type });
}

/** Список с чекбоксами и поиском (выбор студентов/групп/вопросов). */
export function PickList({ items, selected, onToggle, placeholder, maxHeight = 260, renderExtra }: { items: { id: string; label: string; hint?: string }[]; selected: Set<string>; onToggle: (id: string, on: boolean) => void; placeholder: string; maxHeight?: number; renderExtra?: (id: string) => ReactNode }) {
  const { t } = useTranslation('common');
  const [q, setQ] = useState('');
  const qq = q.trim().toLowerCase();
  const shown = qq ? items.filter((i) => i.label.toLowerCase().includes(qq) || (i.hint ?? '').toLowerCase().includes(qq)) : items;
  return (
    <div className="stack" style={{ gap: '0.4rem' }}>
      <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={placeholder} aria-label={t('common.search')} />
      <div style={{ maxHeight, overflowY: 'auto', border: '1px solid var(--border)', borderRadius: 8, padding: '0.25rem' }}>
        {shown.length === 0 && <div className="muted small" style={{ padding: '0.5rem' }}>{t('common.empty')}</div>}
        {shown.map((i) => (
          <div key={i.id} className="row gap wrap" style={{ padding: '0.15rem 0.25rem' }}>
            <label className="check" style={{ border: 0, padding: '0.2rem 0.3rem', flex: 1 }}>
              <input type="checkbox" checked={selected.has(i.id)} onChange={(e) => onToggle(i.id, e.target.checked)} />
              <span>
                {i.label}
                {i.hint && <span className="muted small"> · {i.hint}</span>}
              </span>
            </label>
            {renderExtra && selected.has(i.id) && renderExtra(i.id)}
          </div>
        ))}
      </div>
      <div className="muted small">{t('common.total')}: {selected.size}</div>
    </div>
  );
}
