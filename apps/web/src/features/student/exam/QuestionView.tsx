/**
 * Ввод ответа для десяти типов вопросов (ТЗ §11). Формат ответа совпадает с серверным оцениванием
 * (apps/api/app/services/grading.py): варианты — по id, сопоставление — по индексам, порядок — список индексов.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SessionQuestion } from '../api';
import { studentApi } from '../api';
import { Button } from '@/shared/ui/Button';
import { Icon } from '@/shared/ui/Icon';
import { Alert } from '@/shared/ui/Alert';

type Answer = Record<string, unknown> | null;

export function QuestionView({ q, answer, onChange, blockPaste, readOnly, sessionId }: { q: SessionQuestion; answer: Answer; onChange: (a: Answer) => void; blockPaste?: boolean; readOnly?: boolean; sessionId?: string }) {
  const { t } = useTranslation('student');
  const a = answer ?? {};
  const guard = blockPaste
    ? {
        onPaste: (e: React.ClipboardEvent) => e.preventDefault(),
        onCopy: (e: React.ClipboardEvent) => e.preventDefault(),
        onCut: (e: React.ClipboardEvent) => e.preventDefault(),
      }
    : {};

  switch (q.question_type) {
    case 'single_choice':
    case 'true_false':
      return (
        <fieldset className="stack stack--tight" disabled={readOnly}>
          <legend className="muted small">{t('q.single')}</legend>
          {q.options.map((o) => (
            <label key={o.id} className="check">
              <input type="radio" name={q.question_id} checked={a.option_id === o.id} onChange={() => onChange({ option_id: o.id })} />
              <span>{o.text}</span>
            </label>
          ))}
        </fieldset>
      );

    case 'multiple_choice': {
      const chosen = new Set((a.option_ids as string[] | undefined) ?? []);
      return (
        <fieldset className="stack stack--tight" disabled={readOnly}>
          <legend className="muted small">{t('q.multiple')}</legend>
          {q.options.map((o) => (
            <label key={o.id} className="check">
              <input
                type="checkbox"
                checked={chosen.has(o.id)}
                onChange={(e) => {
                  const next = new Set(chosen);
                  if (e.target.checked) next.add(o.id);
                  else next.delete(o.id);
                  onChange({ option_ids: q.options.map((x) => x.id).filter((id) => next.has(id)) });
                }}
              />
              <span>{o.text}</span>
            </label>
          ))}
          <p className="xs muted">{t('q.multipleHint', { n: chosen.size })}</p>
        </fieldset>
      );
    }

    case 'short_text':
      return (
        <div className="field">
          <label htmlFor={`q-${q.question_id}`} className="muted small">
            {t('q.short')}
          </label>
          <input
            id={`q-${q.question_id}`}
            maxLength={Number(q.config.max_length ?? 500)}
            value={String(a.text ?? '')}
            onChange={(e) => onChange({ text: e.target.value })}
            readOnly={readOnly}
            {...guard}
          />
        </div>
      );

    case 'essay': {
      const text = String(a.text ?? '');
      const words = text.trim() ? text.trim().split(/\s+/).length : 0;
      const min = Number(q.config.min_words ?? 0);
      const enough = !min || words >= min;
      return (
        <div className="field">
          <label htmlFor={`q-${q.question_id}`} className="muted small">
            {t('q.essay')}
          </label>
          <textarea id={`q-${q.question_id}`} rows={12} value={text} onChange={(e) => onChange({ text: e.target.value })} readOnly={readOnly} {...guard} />
          <div className="row between gap-sm">
            <span className={`field__hint ${enough ? '' : 'field__hint--warn'}`}>
              {t('q.essayWords', { n: words, min: min ? ` / ${min}` : '' })}
            </span>
            <span className="xs muted">{text.length} {t('q.chars')}</span>
          </div>
        </div>
      );
    }

    case 'numeric':
      return (
        <div className="field">
          <label htmlFor={`q-${q.question_id}`} className="muted small">
            {t('q.numeric')} {q.config.unit ? `(${String(q.config.unit)})` : ''}
          </label>
          <input
            id={`q-${q.question_id}`}
            inputMode="decimal"
            className="mono"
            value={String(a.value ?? '')}
            onChange={(e) => onChange({ value: e.target.value })}
            readOnly={readOnly}
            {...guard}
            style={{ maxWidth: 240, fontSize: 'var(--fs-lg)' }}
          />
        </div>
      );

    case 'matching': {
      const left = (q.config.left as string[] | undefined) ?? [];
      const right = (q.config.right as { index: number; text: string }[] | undefined) ?? [];
      const matches = (a.matches as Record<string, number> | undefined) ?? {};
      const used = new Set(Object.values(matches));
      return (
        <div className="stack stack--tight">
          <div className="muted small">{t('q.matching')}</div>
          {left.map((l, i) => (
            <div key={i} className="match-row">
              <span className="match-row__left">{l}</span>
              <Icon name="chevron-right" size={16} className="muted" />
              <select
                aria-label={l}
                value={matches[String(i)] ?? ''}
                disabled={readOnly}
                onChange={(e) => onChange({ matches: { ...matches, [String(i)]: e.target.value === '' ? undefined : Number(e.target.value) } })}
              >
                <option value="">{t('q.matchingSelect')}</option>
                {right.map((r) => (
                  <option key={r.index} value={r.index} disabled={used.has(r.index) && matches[String(i)] !== r.index}>
                    {r.text}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>
      );
    }

    case 'ordering': {
      const items = (q.config.items as { index: number; text: string }[] | undefined) ?? [];
      const order = ((a.order as number[] | undefined) ?? items.map((i) => i.index)).filter((i) => items.some((x) => x.index === i));
      const byIndex = new Map(items.map((i) => [i.index, i.text]));
      const move = (pos: number, dir: -1 | 1) => {
        const next = [...order];
        const j = pos + dir;
        if (j < 0 || j >= next.length) return;
        [next[pos], next[j]] = [next[j]!, next[pos]!];
        onChange({ order: next });
      };
      return (
        <div className="stack stack--tight">
          <div className="muted small">{t('q.ordering')}</div>
          <ol className="order-list">
            {order.map((idx, pos) => (
              <li key={idx} className="order-list__item">
                <span className="order-list__num">{pos + 1}</span>
                <span className="flex-1">{byIndex.get(idx)}</span>
                <span className="row gap-sm">
                  <Button size="sm" variant="ghost" onClick={() => move(pos, -1)} disabled={readOnly || pos === 0} aria-label={t('q.up')}>
                    ↑
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => move(pos, 1)} disabled={readOnly || pos === order.length - 1} aria-label={t('q.down')}>
                    ↓
                  </Button>
                </span>
              </li>
            ))}
          </ol>
        </div>
      );
    }

    case 'fill_in_the_blank': {
      const blanks = (q.config.blanks as string[] | undefined) ?? [];
      const vals = (a.blanks as Record<string, string> | undefined) ?? {};
      return (
        <div className="stack stack--tight">
          <div className="muted small">{t('q.blank')}</div>
          <div className="grid grid--3">
            {blanks.map((b) => (
              <div key={b} className="field">
                <label htmlFor={`q-${q.question_id}-${b}`} className="field__label">
                  {b}
                </label>
                <input id={`q-${q.question_id}-${b}`} value={vals[b] ?? ''} readOnly={readOnly} onChange={(e) => onChange({ blanks: { ...vals, [b]: e.target.value } })} {...guard} />
              </div>
            ))}
          </div>
        </div>
      );
    }

    case 'file_upload':
      return <FileAnswer q={q} answer={a} onChange={onChange} readOnly={readOnly} sessionId={sessionId} />;

    default:
      return <pre className="code-block">{JSON.stringify(q, null, 2)}</pre>;
  }
}

function FileAnswer({ q, answer, onChange, readOnly, sessionId }: { q: SessionQuestion; answer: Record<string, unknown>; onChange: (a: Answer) => void; readOnly?: boolean; sessionId?: string }) {
  const { t } = useTranslation('student');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const exts = (q.config.allowed_extensions as string[] | undefined) ?? [];
  const maxMb = Number(q.config.max_size_mb ?? 10);

  async function upload(file: File) {
    if (!sessionId) return;
    setBusy(true);
    setErr(null);
    try {
      const ext = file.name.split('.').pop()?.toLowerCase() ?? 'bin';
      const pres = await studentApi.presign({ session_id: sessionId, media_kind: 'answer_file', content_type: file.type || 'application/octet-stream', ext, size_bytes: file.size });
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const sha = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      if (pres.upload_mode === 'presigned' && pres.upload.url) {
        const r = await fetch(pres.upload.url, { method: 'PUT', headers: pres.upload.headers, body: file });
        if (!r.ok) throw new Error(`upload ${r.status}`);
        await studentApi.complete(pres.media_id, { sha256: sha, size_bytes: file.size });
      } else {
        await studentApi.streamUpload(pres.stream_upload_path, file, file.name);
      }
      onChange({ ...answer, media_id: pres.media_id, filename: file.name, size: file.size, sha256: sha });
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'upload_failed');
    } finally {
      setBusy(false);
    }
  }

  const uploaded = Boolean(answer.filename);

  return (
    <div className="stack stack--tight">
      <div className="muted small">
        {t('q.file')} — {t('q.fileHint', { ext: exts.join(', ') || '*', mb: maxMb })}
      </div>

      {!readOnly && (
        <label className={`dropzone ${uploaded ? 'dropzone--done' : ''}`}>
          <Icon name={uploaded ? 'success' : 'upload'} size={26} />
          <span className="dropzone__text">{uploaded ? t('q.fileChosen', { name: String(answer.filename) }) : t('q.file')}</span>
          <input
            type="file"
            accept={exts.map((e) => `.${e}`).join(',') || undefined}
            disabled={busy}
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              if (f.size > maxMb * 1024 * 1024 || (exts.length && !exts.includes(f.name.split('.').pop()?.toLowerCase() ?? ''))) {
                setErr(t('q.fileHint', { ext: exts.join(', '), mb: maxMb }));
                return;
              }
              void upload(f);
            }}
          />
        </label>
      )}

      {busy && <span className="muted small">{t('q.fileUploading')}</span>}
      {uploaded && !busy && (
        <span className="small row gap-sm">
          <Icon name="check" size={15} /> {t('q.fileUploaded')}
          {typeof answer.size === 'number' && <span className="muted">({Math.round((answer.size as number) / 1024)} KB)</span>}
        </span>
      )}
      {err && <Alert kind="error" title={err} />}

      <div className="field">
        <label htmlFor={`q-${q.question_id}-c`} className="muted small">
          {t('q.comment')}
        </label>
        <textarea id={`q-${q.question_id}-c`} rows={3} value={String(answer.comment ?? '')} readOnly={readOnly} onChange={(e) => onChange({ ...answer, comment: e.target.value })} />
      </div>
    </div>
  );
}
