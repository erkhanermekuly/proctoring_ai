/** Отображение ответа студента по типу вопроса (ТЗ §11) — для проверки и обзора сессии. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { teacherApi } from './api';
import { ErrorAlert } from './common';
import { Button } from '@/shared/ui/Button';

export function AnswerView({ type, answer, options, config }: { type: string; answer: Record<string, unknown> | null | undefined; options?: { id: string; text: string }[]; config?: Record<string, unknown> | null }) {
  const { t } = useTranslation(['teacher', 'common']);
  if (!answer || Object.keys(answer).length === 0) return <span className="muted">{t('answer.empty')}</span>;
  const optText = (id: unknown) => options?.find((o) => o.id === id)?.text ?? String(id);
  const cfg = config ?? {};
  switch (type) {
    case 'single_choice':
    case 'true_false':
      return <span>{optText(answer.option_id)}</span>;
    case 'multiple_choice':
      return (
        <ul className="small" style={{ margin: 0 }}>
          {((answer.option_ids as unknown[]) ?? []).map((id) => (
            <li key={String(id)}>{optText(id)}</li>
          ))}
        </ul>
      );
    case 'short_text':
      return <span>{String(answer.text ?? '')}</span>;
    case 'essay':
      return <div style={{ whiteSpace: 'pre-wrap' }}>{String(answer.text ?? '')}</div>;
    case 'numeric':
      return (
        <span className="mono">
          {String(answer.value ?? '')} {cfg.unit ? String(cfg.unit) : ''}
        </span>
      );
    case 'matching': {
      const left = (cfg.left as string[] | undefined) ?? ((cfg.pairs as { left: string }[] | undefined) ?? []).map((p) => p.left);
      const right = (cfg.right as { index: number; text: string }[] | undefined) ?? ((cfg.pairs as { right: string }[] | undefined) ?? []).map((p, index) => ({ index, text: p.right }));
      const matches = (answer.matches as Record<string, number> | undefined) ?? {};
      return (
        <ul className="small" style={{ margin: 0 }}>
          {Object.entries(matches).map(([l, r]) => (
            <li key={l}>
              {left[Number(l)] ?? l} → {right.find((x) => x.index === r)?.text ?? String(r)}
            </li>
          ))}
        </ul>
      );
    }
    case 'ordering': {
      const items = ((cfg.items as ({ index: number; text: string } | string)[] | undefined) ?? []).map((it, index) => (typeof it === 'string' ? { index, text: it } : it));
      const order = (answer.order as number[] | undefined) ?? [];
      return (
        <ol className="small" style={{ margin: 0 }}>
          {order.map((idx) => (
            <li key={idx}>{items.find((x) => x.index === idx)?.text ?? String(idx)}</li>
          ))}
        </ol>
      );
    }
    case 'fill_in_the_blank': {
      const blanks = (answer.blanks as Record<string, string> | undefined) ?? {};
      return (
        <ul className="small" style={{ margin: 0 }}>
          {Object.entries(blanks).map(([k, v]) => (
            <li key={k}>
              <span className="muted">{k}:</span> {v}
            </li>
          ))}
        </ul>
      );
    }
    case 'file_upload':
      return <FileAnswer answer={answer} />;
    default:
      return <code className="small">{JSON.stringify(answer)}</code>;
  }
}

function FileAnswer({ answer }: { answer: Record<string, unknown> }) {
  const { t } = useTranslation(['teacher', 'common']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const mediaId = typeof answer.media_id === 'string' ? answer.media_id : null;
  async function download() {
    if (!mediaId) return;
    setBusy(true);
    setError(null);
    try {
      const d = await teacherApi.mediaDownload(mediaId, 'download');
      window.open(d.url, '_blank', 'noopener');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="stack" style={{ gap: '0.25rem' }}>
      <div className="row gap wrap small">
        <span>📎 {String(answer.filename ?? mediaId ?? '—')}</span>
        {typeof answer.size === 'number' && <span className="muted">{(answer.size / 1024 / 1024).toFixed(2)} MB</span>}
        {mediaId && (
          <Button size="sm" loading={busy} onClick={download}>
            {t('common:common.download')}
          </Button>
        )}
      </div>
      {typeof answer.comment === 'string' && answer.comment && <div className="small">{answer.comment}</div>}
      <ErrorAlert error={error} onClose={() => setError(null)} />
    </div>
  );
}
