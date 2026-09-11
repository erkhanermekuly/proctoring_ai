import { useState, type FormEvent } from 'react';
import { useNavigate, useParams, Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { studentApi } from './api';
import { useApi } from '@/shared/hooks/useApi';
import { Card, PageHeader, EmptyState } from '@/shared/ui/Card';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Field } from '@/shared/ui/Field';
import { Button } from '@/shared/ui/Button';
import { Alert } from '@/shared/ui/Alert';
import { Icon } from '@/shared/ui/Icon';
import { CardsSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { ApiError } from '@/shared/api/client';
import { fmtDateTime } from '@/shared/utils/format';

const FLOW = ['SUBMITTED', 'UNDER_REVIEW', 'ACCEPTED'] as const;

export function AppealsListPage() {
  const { t } = useTranslation(['student', 'common']);
  const { data, loading } = useApi(() => studentApi.appeals(), []);
  const items = data?.items ?? [];

  return (
    <div className="page">
      <PageHeader title={t('appeals.title')} subtitle={t('appeals.lead')} />
      {loading && !data && <CardsSkeleton count={2} />}
      {data && items.length === 0 && <EmptyState title={t('appeals.empty')}>{t('appeals.emptyHint')}</EmptyState>}

      {items.map((a) => {
        const stage = a.status === 'REJECTED' ? -1 : FLOW.indexOf(a.status as (typeof FLOW)[number]);
        return (
          <Card
            key={a.id}
            icon="appeal"
            title={fmtDateTime(a.created_at)}
            actions={<Badge tone={statusTone(a.status)} dot>{t(`common:status.${a.status}`)}</Badge>}
          >
            <p>{a.reason}</p>

            {a.status !== 'REJECTED' && (
              <ol className="appeal-flow" aria-label={t('appeals.progress')}>
                {FLOW.map((s, i) => (
                  <li key={s} className={i <= stage ? 'appeal-flow__step appeal-flow__step--done' : 'appeal-flow__step'}>
                    <span className="appeal-flow__dot" />
                    <span>{t(`common:status.${s}`)}</span>
                  </li>
                ))}
              </ol>
            )}

            {a.decision_comment && (
              <Alert kind={a.status === 'ACCEPTED' ? 'success' : 'info'} title={t('appeals.decision')}>
                {a.decision_comment}
              </Alert>
            )}

            <Link className="link small" to={`/student/results/${a.session_id}`}>
              <Icon name="results" size={14} /> {t('appeals.toResult')}
            </Link>
          </Card>
        );
      })}
    </div>
  );
}

export function NewAppealPage() {
  const { t } = useTranslation(['student', 'common']);
  const { sessionId = '' } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { data: incidents } = useApi(() => studentApi.incidents(sessionId).catch(() => []), [sessionId]);
  const [incidentId, setIncidentId] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await studentApi.createAppeal({ session_id: sessionId, incident_id: incidentId || null, reason });
      toast.success(t('appeals.submitted'));
      navigate('/student/appeals');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('common:errors.generic'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="page narrow">
      <PageHeader
        title={t('appeals.new')}
        breadcrumbs={
          <>
            <Link to="/student/appeals">{t('appeals.title')}</Link>
            <span className="breadcrumbs__sep">/</span>
            <span>{t('appeals.new')}</span>
          </>
        }
      />

      <Card ornament>
        <Alert kind="info" title={t('appeals.notice')} />
        <form className="stack" onSubmit={submit} noValidate>
          <Field label={t('appeals.incident')} htmlFor="appeal-incident" hint={t('appeals.incidentHint')}>
            <select id="appeal-incident" value={incidentId} onChange={(e) => setIncidentId(e.target.value)}>
              <option value="">{t('appeals.noIncident')}</option>
              {incidents?.map((i) => (
                <option key={i.id} value={i.id}>
                  {fmtDateTime(i.started_at)} · {t(`common:events.${i.incident_type}`, { defaultValue: i.incident_type })} · {t(`common:status.${i.status}`)}
                </option>
              ))}
            </select>
          </Field>

          <Field label={t('appeals.reason')} htmlFor="appeal-reason" hint={t('appeals.reasonHint')} required error={reason.length > 0 && reason.trim().length < 10 ? t('appeals.reasonShort') : null}>
            <textarea id="appeal-reason" minLength={10} required rows={7} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>

          {error && <Alert kind="error" title={error} />}

          <div className="row gap wrap">
            <Button type="submit" variant="primary" icon="send" loading={busy} disabled={reason.trim().length < 10}>
              {t('appeals.submit')}
            </Button>
            <Button type="button" onClick={() => navigate(-1)}>
              {t('common:common.cancel')}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
