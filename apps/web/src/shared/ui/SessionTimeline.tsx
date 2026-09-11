/** Объединённая временная шкала сессии: события, инциденты, review, evidence, статусы, сообщения (ТЗ §8, §9, §16). */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import './sharedLocales';
import { Badge, severityTone } from './Badge';
import { fmtDuration, fmtTime } from '@/shared/utils/format';

export type TimelineKind = 'event' | 'incident' | 'review' | 'media' | 'status' | 'message';
export interface TimelineItem { ts: string; kind: TimelineKind; id: string | null; title: string; severity: string | null; is_technical: boolean | null; ended_at: string | null; data: Record<string, unknown> }

const KINDS: TimelineKind[] = ['event', 'incident', 'review', 'media', 'status', 'message'];
const ALIAS: Record<string, string> = { PHONE: 'PHONE_DETECTED', BOOK_PAPER: 'BOOK_PAPER_DETECTED', SECOND_DEVICE: 'SECOND_DEVICE_DETECTED', HEADPHONES: 'HEADPHONES_DETECTED' };

export function SessionTimeline({ items, onSelect, selectedId }: { items: TimelineItem[]; onSelect?: (item: TimelineItem) => void; selectedId?: string | null }) {
  const { t } = useTranslation(['shared', 'common']);
  const [hidden, setHidden] = useState<Set<TimelineKind>>(new Set());
  const counts = useMemo(() => items.reduce<Record<string, number>>((acc, i) => ({ ...acc, [i.kind]: (acc[i.kind] ?? 0) + 1 }), {}), [items]);
  const visible = items.filter((i) => !hidden.has(i.kind));
  const toggle = (k: TimelineKind) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const title = (i: TimelineItem) => {
    const key = i.title.toUpperCase();
    return t(`common:events.${ALIAS[key] ?? key}`, { defaultValue: i.title });
  };
  const dur = (i: TimelineItem) => (i.ended_at ? fmtDuration((new Date(i.ended_at).getTime() - new Date(i.ts).getTime()) / 1000) : null);
  return (
    <div className="stack">
      <fieldset className="row gap wrap small" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="muted">{t('timeline.filter')}</legend>
        {KINDS.filter((k) => counts[k]).map((k) => (
          <label key={k} className="check" style={{ padding: '0.25rem 0.5rem' }}>
            <input type="checkbox" checked={!hidden.has(k)} onChange={() => toggle(k)} />
            <span>
              {t(`timeline.kinds.${k}`)} ({counts[k]})
            </span>
          </label>
        ))}
      </fieldset>
      {visible.length === 0 && <p className="muted">{t('timeline.empty')}</p>}
      <ol className="timeline">
        {visible.map((i, idx) => {
          const cls = i.is_technical ? 'technical' : (i.severity ?? '');
          const conf = i.data.confidence !== undefined ? Number(i.data.confidence) : null;
          const q = i.data.quality_score !== undefined ? Number(i.data.quality_score) : null;
          const selectable = onSelect && (i.kind === 'incident' || i.kind === 'media');
          return (
            <li key={`${i.kind}-${i.id ?? idx}`} className={cls} aria-current={selectedId && i.id === selectedId ? 'true' : undefined}>
              <div className="row gap wrap small">
                <time dateTime={i.ts} className="mono muted">
                  {fmtTime(i.ts)}
                </time>
                <Badge tone={i.kind === 'event' || i.kind === 'incident' ? severityTone(i.severity, !!i.is_technical) : 'neutral'}>{t(`timeline.kinds.${i.kind}`)}</Badge>
                {selectable ? (
                  <button type="button" className="link" style={{ background: 'none', border: 0, padding: 0, font: 'inherit', cursor: 'pointer', color: 'var(--primary)' }} onClick={() => onSelect(i)}>
                    {title(i)}
                  </button>
                ) : (
                  <span>{title(i)}</span>
                )}
                {dur(i) && <span className="muted">{t('timeline.duration', { d: dur(i) })}</span>}
                {conf !== null && (
                  <span className="muted">
                    {t('timeline.confidence')} {conf.toFixed(2)}
                  </span>
                )}
                {q !== null && (
                  <span className="muted">
                    {t('timeline.quality')} {q.toFixed(2)}
                  </span>
                )}
                {typeof i.data.decision === 'string' && <Badge tone={severityTone(null)}>{t(`common:status.${i.data.decision}`, { defaultValue: i.data.decision })}</Badge>}
                {typeof i.data.status === 'string' && i.kind !== 'review' && <Badge tone="neutral">{t(`common:status.${i.data.status}`, { defaultValue: i.data.status })}</Badge>}
              </div>
              {typeof i.data.summary === 'string' && <div className="small muted">{i.data.summary}</div>}
              {typeof i.data.comment === 'string' && <div className="small">{i.data.comment}</div>}
              {typeof i.data.text === 'string' && <div className="small">{i.data.text}</div>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
