/** Предпросмотр вопроса «как видит студент» (ТЗ §11): правильные ответы скрыты, порядок может быть перемешан. */
import { useTranslation } from 'react-i18next';
import { CHOICE_TYPES, type QuestionFormState } from './questionModel';
import { Alert } from '@/shared/ui/Alert';
import { Badge } from '@/shared/ui/Badge';

export function QuestionPreview({ s }: { s: QuestionFormState }) {
  const { t } = useTranslation(['teacher', 'common']);
  if (!s.text.trim()) return <p className="muted small">{t('questions.previewEmpty')}</p>;
  const options = s.options.filter((o) => o.text.trim());
  const pairs = s.pairs.filter((p) => p.left.trim() && p.right.trim());
  const items = s.items.filter((i) => i.trim());
  const blanks = s.blanks.filter((b) => b.key.trim());
  return (
    <div className="stack" aria-label={t('questions.preview')}>
      <Alert kind="info">{t('questions.previewHint')}</Alert>
      <div className="row gap wrap">
        <Badge tone="neutral">{t(`questionTypes.${s.question_type}`)}</Badge>
        <Badge tone="info">
          {s.default_points} {t('questions.pointsShort')}
        </Badge>
        {s.category.trim() && <Badge tone="neutral">{s.category}</Badge>}
      </div>
      <p className="question-text" style={{ whiteSpace: 'pre-wrap' }}>
        {s.text}
      </p>
      {s.media_url.trim() && (
        <p className="small">
          <a href={s.media_url} target="_blank" rel="noreferrer noopener">
            {t('questions.mediaUrl')}
          </a>
        </p>
      )}
      {CHOICE_TYPES.includes(s.question_type) && (
        <ul className="stack" style={{ listStyle: 'none', margin: 0, padding: 0, gap: 'var(--s-2)' }}>
          {options.map((o, i) => (
            <li key={i}>
              <span className="check" style={{ display: 'inline-flex' }}>
                <input type={s.question_type === 'multiple_choice' ? 'checkbox' : 'radio'} disabled readOnly />
                <span>{o.text}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {(s.question_type === 'short_text' || s.question_type === 'essay') && (
        <textarea rows={s.question_type === 'essay' ? 5 : 2} disabled placeholder={t('questions.previewAnswerPlaceholder')} aria-label={t('questions.previewAnswerPlaceholder')} />
      )}
      {s.question_type === 'numeric' && (
        <p className="small muted">{t('questions.previewNumericHint', { unit: s.unit.trim() ? `, ${s.unit.trim()}` : '' })}</p>
      )}
      {s.question_type === 'matching' && (
        <>
          <p className="small muted">{t('questions.previewMatchHint')}</p>
          <ol className="small">
            {pairs.map((p, i) => (
              <li key={i}>
                {p.left} → <span className="muted">…</span>
              </li>
            ))}
          </ol>
        </>
      )}
      {s.question_type === 'ordering' && (
        <>
          <p className="small muted">{t('questions.previewOrderHint')}</p>
          <ul className="small">
            {items.map((it, i) => (
              <li key={i}>{it}</li>
            ))}
          </ul>
        </>
      )}
      {s.question_type === 'fill_in_the_blank' && (
        <>
          <p className="small muted">{t('questions.previewBlankHint')}</p>
          <ul className="small" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {blanks.map((b, i) => (
              <li key={i} className="row gap">
                <span className="mono muted">{b.key}</span>
                <input disabled readOnly aria-label={b.key} style={{ maxWidth: 220 }} />
              </li>
            ))}
          </ul>
        </>
      )}
      {s.question_type === 'file_upload' && <p className="small muted">{t('questions.previewFileHint', { ext: s.allowed_extensions, mb: s.max_size_mb })}</p>}
    </div>
  );
}
