/**
 * Экзаменационная комиссия (ТЗ §4, §9): эскалированные инциденты, спорные случаи и апелляции.
 * Итоговое дисциплинарное решение принимает человек; AI-оценка — только вспомогательный материал (ТЗ §27).
 */
import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import './proctor.css';
import { proctorApi, type Appeal, type IncidentDetail } from './api';
import { IncidentsQueuePage } from './IncidentsQueuePage';
import { IncidentCard } from './IncidentCard';
import { ChipToggle } from './components';
import { useApi } from '@/shared/hooks/useApi';
import { Card, EmptyState, Hero, Stat } from '@/shared/ui/Card';
import { Badge, statusTone } from '@/shared/ui/Badge';
import { Button } from '@/shared/ui/Button';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { Tabs } from '@/shared/ui/Tabs';
import { Skeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';

const APPEAL_STATUSES = ['SUBMITTED', 'UNDER_REVIEW', 'ACCEPTED', 'REJECTED'] as const;

export function CommitteePage() {
  const { t } = useTranslation(['proctor', 'common']);
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') ?? 'escalated';
  const setTab = (key: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (key === 'escalated') next.delete('tab');
        else next.set('tab', key);
        return next;
      },
      { replace: true },
    );

  const { data: escalated } = useApi(() => proctorApi.incidents({ escalated_to: 'committee', page_size: 1 }).catch(() => ({ items: [], total: 0 })), []);
  const { data: appealedIncidents } = useApi(() => proctorApi.incidents({ status: 'APPEALED', page_size: 1 }).catch(() => ({ items: [], total: 0 })), []);
  const { data: appeals } = useApi(() => proctorApi.appeals({ status: 'SUBMITTED' }).catch(() => ({ items: [], total: 0 })), []);

  return (
    <div className="page">
      <Hero title={t('committee.title')} lead={t('committee.subtitle')}>
        <div className="grid grid--stats" style={{ marginTop: 'var(--s-4)' }}>
          <Stat icon="committee" label={t('committee.escalated')} value={escalated?.total ?? 0} tone={escalated?.total ? 'warning' : 'default'} />
          <Stat icon="appeal" label={t('committee.appealed')} value={appealedIncidents?.total ?? 0} />
          <Stat icon="report" label={t('committee.appealsNew')} value={appeals?.total ?? 0} tone={appeals?.total ? 'warning' : 'default'} />
        </div>
      </Hero>
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { key: 'escalated', label: t('committee.escalated'), count: escalated?.total },
          { key: 'appealed', label: t('committee.appealed'), count: appealedIncidents?.total },
          { key: 'appeals', label: t('committee.appeals'), count: appeals?.total },
        ]}
      />
      {tab === 'escalated' && <IncidentsQueuePage committee embedded />}
      {tab === 'appealed' && <AppealedIncidents />}
      {tab === 'appeals' && <AppealsBoard />}
      <p className="muted small">{t('common:risk.disclaimer')}</p>
    </div>
  );
}

/** Инциденты, по которым студент подал апелляцию: решение комиссии закрывает спор. */
function AppealedIncidents() {
  const { t } = useTranslation(['proctor', 'common']);
  const toast = useToast();
  const { data, loading, reload } = useApi(() => proctorApi.incidents({ status: 'APPEALED', page_size: 100 }), []);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function resolve(id: string) {
    setBusy(id);
    setError(null);
    try {
      await proctorApi.resolve(id);
      toast.success(t('committee.resolved'));
      await reload();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : t('common:errors.generic');
      setError(msg);
      toast.error(t('common:errors.generic'), msg);
    } finally {
      setBusy(null);
    }
  }

  if (loading && !data) return <Skeleton variant="card" count={2} />;
  if (!data) return null;
  if (data.items.length === 0) return <EmptyState title={t('committee.empty')}>{t('committee.emptyHint')}</EmptyState>;

  return (
    <div className="stack">
      {error && <Alert kind="error" title={error} onClose={() => setError(null)} />}
      {data.items.map((i) => (
        <div key={i.id} className="stack stack--tight">
          <div className="row gap wrap between">
            <Link className="link" to={`/proctor/sessions/${i.session_id}`}>
              {t('card.title')} →
            </Link>
            <Button size="sm" icon="check" loading={busy === i.id} onClick={() => void resolve(i.id)}>
              {t('incident.resolve')}
            </Button>
          </div>
          <IncidentCard incident={i} onChanged={() => void reload()} />
        </div>
      ))}
    </div>
  );
}

/** Апелляции студентов: обоснование, связанный инцидент и решение комиссии. */
export function AppealsBoard() {
  const { t } = useTranslation(['proctor', 'common']);
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const status = params.get('appeal') ?? 'SUBMITTED';
  const setStatus = (v: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (v === 'SUBMITTED') next.delete('appeal');
        else next.set('appeal', v);
        return next;
      },
      { replace: true },
    );

  const { data, loading, reload } = useApi(() => proctorApi.appeals({ status: status === 'all' ? undefined : status }), [status]);
  const [comments, setComments] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decide(a: Appeal, st: string) {
    setBusy(a.id);
    setError(null);
    try {
      await proctorApi.decideAppeal(a.id, { status: st, decision_comment: comments[a.id] });
      toast.success(t('committee.decisionSaved'), t(`common:status.${st}`, { defaultValue: st }));
      await reload();
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : t('common:errors.generic');
      setError(msg);
      toast.error(t('common:errors.generic'), msg);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="stack">
      <div className="pr-filters">
        <span className="pr-filters__legend">{t('common:common.status')}</span>
        <div className="pr-filters__group" role="group" aria-label={t('common:common.status')}>
          <ChipToggle label={t('common:common.all')} active={status === 'all'} onClick={() => setStatus('all')} />
          {APPEAL_STATUSES.map((s) => (
            <ChipToggle key={s} label={t(`common:status.${s}`)} active={status === s} onClick={() => setStatus(s)} />
          ))}
        </div>
      </div>
      {error && <Alert kind="error" title={error} onClose={() => setError(null)} />}
      {loading && !data && <Skeleton variant="card" count={2} />}
      {data && data.items.length === 0 && <EmptyState title={t('committee.noAppeals')}>{t('committee.noAppealsHint')}</EmptyState>}
      {data?.items.map((a) => (
        <AppealCard key={a.id} appeal={a} comment={comments[a.id] ?? ''} onComment={(v) => setComments((c) => ({ ...c, [a.id]: v }))} onDecide={decide} busy={busy === a.id} />
      ))}
    </div>
  );
}

function AppealCard({ appeal, comment, onComment, onDecide, busy }: { appeal: Appeal; comment: string; onComment: (v: string) => void; onDecide: (a: Appeal, st: string) => void; busy: boolean }) {
  const { t } = useTranslation(['proctor', 'common']);
  const [incident, setIncident] = useState<IncidentDetail | null>(null);
  const [showIncident, setShowIncident] = useState(false);

  useEffect(() => {
    if (!showIncident || incident || !appeal.incident_id) return;
    void proctorApi
      .incident(appeal.incident_id)
      .then(setIncident)
      .catch(() => setIncident(null));
  }, [showIncident, incident, appeal.incident_id]);

  const decidable = ['SUBMITTED', 'UNDER_REVIEW'].includes(appeal.status);
  return (
    <Card
      title={t('committee.appealOf', { date: fmtDateTime(appeal.created_at) })}
      icon="appeal"
      actions={<Badge tone={statusTone(appeal.status)}>{t(`common:status.${appeal.status}`, { defaultValue: appeal.status })}</Badge>}
      footer={
        <div className="row gap wrap between">
          <Link className="link" to={`/proctor/sessions/${appeal.session_id}`}>
            {t('card.title')} →
          </Link>
          {appeal.incident_id && (
            <Button size="sm" variant="ghost" icon="incident" onClick={() => setShowIncident((v) => !v)} aria-expanded={showIncident}>
              {showIncident ? t('common:common.close') : t('committee.showIncident')}
            </Button>
          )}
        </div>
      }
    >
      <div className="stack">
        <div>
          <div className="muted small">{t('committee.reason')}</div>
          <p style={{ margin: 0 }}>{appeal.reason}</p>
        </div>
        {showIncident && (incident ? <IncidentCard incident={incident} compact /> : <Skeleton variant="row" count={2} />)}
        {appeal.decision_comment && (
          <div>
            <div className="muted small">{t('committee.decide')}</div>
            <p style={{ margin: 0 }}>{appeal.decision_comment}</p>
          </div>
        )}
        {decidable && (
          <>
            <Field label={t('committee.decisionComment')} htmlFor={`c-${appeal.id}`} hint={t('committee.decisionHint')}>
              <input id={`c-${appeal.id}`} value={comment} onChange={(e) => onComment(e.target.value)} />
            </Field>
            <div className="row gap wrap">
              {appeal.status === 'SUBMITTED' && (
                <Button size="sm" icon="eye" loading={busy} onClick={() => onDecide(appeal, 'UNDER_REVIEW')}>
                  {t('committee.underReview')}
                </Button>
              )}
              <Button size="sm" variant="success" icon="check" loading={busy} onClick={() => onDecide(appeal, 'ACCEPTED')}>
                {t('committee.accept')}
              </Button>
              <Button size="sm" variant="danger" icon="close" loading={busy} onClick={() => onDecide(appeal, 'REJECTED')}>
                {t('committee.rejectAppeal')}
              </Button>
            </div>
          </>
        )}
      </div>
    </Card>
  );
}
