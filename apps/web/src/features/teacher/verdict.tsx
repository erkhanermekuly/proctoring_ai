/**
 * AI-вердикт OpenProctorAI и решение человека (ADR-022). Вердикт — рекомендация по сумме severity нарушений;
 * засчитать или аннулировать результат может только человек с обязательной причиной (ADR-003).
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { teacherApi, type VerdictFields } from './api';
import { ErrorAlert, eventLabel, useHas } from './common';
import { Badge } from '@/shared/ui/Badge';
import { Button } from '@/shared/ui/Button';
import { Modal } from '@/shared/ui/Modal';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';

type Tone = 'success' | 'warning' | 'danger' | 'neutral' | 'info';

/** Итог для отображения: решение человека важнее авто-вердикта (подписи как verdictToLabel OpenProctorAI). */
export function verdictView(v: Pick<VerdictFields, 'verdict' | 'verdict_override'>): { key: string; tone: Tone } {
  if (v.verdict_override === 'annulled') return { key: 'annulled', tone: 'danger' };
  if (v.verdict_override === 'passed') return { key: 'counted', tone: 'success' };
  switch (v.verdict) {
    case 'passed':
      return { key: 'passed', tone: 'success' };
    case 'failed':
      return { key: 'failed', tone: 'neutral' };
    case 'suspicious':
    case 'warning':
      return { key: 'suspicious', tone: 'warning' };
    case 'violation':
      return { key: 'violation', tone: 'danger' };
    default:
      return { key: 'pending', tone: 'info' };
  }
}

export function VerdictBadge({ data }: { data: Pick<VerdictFields, 'verdict' | 'verdict_override' | 'ai_summary'> }) {
  const { t } = useTranslation('teacher');
  const v = verdictView(data);
  const s = data.ai_summary;
  const title = s ? t('verdict.summaryShort', { n: Number(s.total_violations ?? 0), severity: Number(s.total_severity ?? 0) }) : undefined;
  return (
    <Badge tone={v.tone} title={title}>
      {t(`verdict.label.${v.key}`)}
    </Badge>
  );
}

export function VerdictPanel({ sessionId, data, onChange }: { sessionId: string; data: VerdictFields; onChange: (v: VerdictFields) => void }) {
  const { t } = useTranslation(['teacher', 'common']);
  const has = useHas();
  const toast = useToast();
  const [action, setAction] = useState<'passed' | 'annulled' | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const canDecide = has('results:grade') || has('incidents:final');
  const s = data.ai_summary;
  const counts = Object.entries((s?.type_counts as Record<string, number> | undefined) ?? {}).sort((a, b) => b[1] - a[1]);

  async function submit() {
    if (!action || reason.trim().length < 3) return;
    setBusy(true);
    setError(null);
    try {
      const res = await teacherApi.overrideVerdict(sessionId, { action, reason: reason.trim() });
      onChange({ ...data, ...res });
      toast.success(t(action === 'annulled' ? 'verdict.annulledDone' : 'verdict.countedDone'));
      setAction(null);
      setReason('');
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack stack--tight">
      <div className="row gap-sm wrap">
        <VerdictBadge data={data} />
        {data.verdict_override && data.verdict && <span className="small muted">{t('verdict.aiWas', { label: t(`verdict.label.${verdictView({ verdict: data.verdict, verdict_override: null }).key}`) })}</span>}
      </div>
      {s ? (
        <p className="small" style={{ margin: 0 }}>
          {t('verdict.summary', { n: Number(s.total_violations ?? 0), severity: Number(s.total_severity ?? 0), percent: s.score_percent ?? '—', pass: s.pass_mark ?? 70 })}
        </p>
      ) : (
        <p className="small muted" style={{ margin: 0 }}>{t('verdict.notComputed')}</p>
      )}
      {counts.length > 0 && (
        <ul className="small" style={{ margin: 0, paddingInlineStart: '1.1rem' }}>
          {counts.map(([type, n]) => (
            <li key={type}>
              {eventLabel(t, type)} — {n}
            </li>
          ))}
        </ul>
      )}
      {data.verdict_override && (
        <Alert kind={data.verdict_override === 'annulled' ? 'warning' : 'info'} title={t(`verdict.overrideTitle.${data.verdict_override}`)}>
          <div className="small">{data.override_reason}</div>
          <div className="xs muted">{fmtDateTime(data.override_at)}</div>
        </Alert>
      )}
      <p className="xs muted" style={{ margin: 0 }}>{t('verdict.disclaimer')}</p>
      {canDecide && (
        <div className="row gap-sm wrap">
          <Button size="sm" variant="success" icon="check" onClick={() => setAction('passed')} disabled={data.verdict_override === 'passed'}>
            {t('verdict.count')}
          </Button>
          <Button size="sm" variant="danger" icon="close" onClick={() => setAction('annulled')} disabled={data.verdict_override === 'annulled'}>
            {t('verdict.annul')}
          </Button>
        </div>
      )}
      <Modal
        open={action !== null}
        title={t(action === 'annulled' ? 'verdict.annulTitle' : 'verdict.countTitle')}
        onClose={() => setAction(null)}
        footer={
          <>
            <Button onClick={() => setAction(null)}>{t('common:common.cancel')}</Button>
            <Button variant={action === 'annulled' ? 'danger' : 'primary'} loading={busy} disabled={reason.trim().length < 3} onClick={() => void submit()}>
              {t(action === 'annulled' ? 'verdict.annul' : 'verdict.count')}
            </Button>
          </>
        }
      >
        <ErrorAlert error={error} onClose={() => setError(null)} />
        <Field label={t('verdict.reason')} htmlFor="verdict-reason" required hint={t('verdict.reasonHint')}>
          <textarea id="verdict-reason" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} />
        </Field>
      </Modal>
    </div>
  );
}
