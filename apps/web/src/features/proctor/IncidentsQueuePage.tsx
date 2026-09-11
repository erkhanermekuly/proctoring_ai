/**
 * Очередь инцидентов (ТЗ §9): фильтры в URL, массовый review, горячие клавиши.
 * Решение по инциденту всегда принимает человек; AI-сигнал сам по себе нарушением не является (ТЗ §27).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import './proctor.css';
import { proctorApi, type Incident } from './api';
import { IncidentCard } from './IncidentCard';
import { ChipToggle } from './components';
import { useApi } from '@/shared/hooks/useApi';
import { useAuth } from '@/app/auth/store';
import { PageHeader, EmptyState, Stat } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Modal } from '@/shared/ui/Modal';
import { Field } from '@/shared/ui/Field';
import { Alert } from '@/shared/ui/Alert';
import { Skeleton } from '@/shared/ui/Skeleton';
import { ProgressBar } from '@/shared/ui/ProgressRing';
import { useToast } from '@/shared/ui/Toast';
import { ApiError } from '@/shared/api/client';

const STATUSES = ['NEEDS_REVIEW', 'CONFIRMED', 'REJECTED', 'INCONCLUSIVE', 'APPEALED', 'RESOLVED'] as const;
const SEVERITIES = ['low', 'medium', 'high'] as const;
const OPEN_STATUSES = ['NEEDS_REVIEW', 'NEW', 'AUTO_GROUPED'];
const HOTKEYS: Record<string, string> = { c: 'CONFIRMED', r: 'REJECTED', i: 'INCONCLUSIVE' };

export function IncidentsQueuePage({ committee, embedded }: { committee?: boolean; embedded?: boolean }) {
  const { t } = useTranslation(['proctor', 'common']);
  const has = useAuth((s) => s.has);
  const toast = useToast();
  const [params, setParams] = useSearchParams();

  const prefix = committee ? 'c_' : '';
  const get = useCallback((key: string) => params.get(prefix + key) ?? '', [params, prefix]);
  const setParam = useCallback(
    (key: string, value: string | null) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null || value === '') next.delete(prefix + key);
          else next.set(prefix + key, value);
          return next;
        },
        { replace: true },
      );
    },
    [setParams, prefix],
  );

  // 'all' — явное значение «без фильтра», чтобы отличать его от значения по умолчанию.
  const status = get('status') || (committee ? 'all' : 'NEEDS_REVIEW');
  const severity = get('severity') || 'all';
  const technical = get('tech') || (committee ? 'all' : 'false');
  const examId = get('exam');

  const { data: exams } = useApi(() => proctorApi.exams().catch(() => []), []);
  const query = useMemo(
    () => ({
      status: status === 'all' ? undefined : status,
      severity: severity === 'all' ? undefined : severity,
      is_technical: technical === 'all' ? undefined : technical === 'true',
      exam_id: examId || undefined,
      escalated_to: committee ? 'committee' : undefined,
      page_size: 100,
    }),
    [status, severity, technical, examId, committee],
  );
  const { data, loading, error, reload } = useApi(() => proctorApi.incidents(query), [query], { intervalMs: 20000 });

  const items = useMemo(() => data?.items ?? [], [data]);
  const kpi = useMemo(
    () => ({
      total: data?.total ?? 0,
      open: items.filter((i) => OPEN_STATUSES.includes(i.status)).length,
      high: items.filter((i) => i.severity === 'high' && !i.is_technical).length,
      escalated: items.filter((i) => i.escalated || !!i.escalated_to).length,
    }),
    [items, data],
  );

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [activeId, setActiveId] = useState<string | null>(null);
  const [pending, setPending] = useState<{ decision: string; ids: string[] } | null>(null);
  const [comment, setComment] = useState('');
  const [progress, setProgress] = useState<number | null>(null);

  const reviewable = useMemo(() => items.filter((i) => OPEN_STATUSES.includes(i.status) || (has('incidents:final') && !OPEN_STATUSES.includes(i.status))), [items, has]);

  useEffect(() => {
    setSelected((prev) => new Set([...prev].filter((id) => items.some((i) => i.id === id))));
    setActiveId((prev) => (prev && items.some((i) => i.id === prev) ? prev : (reviewable[0]?.id ?? null)));
  }, [items, reviewable]);

  const toggleSelected = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const askDecision = useCallback(
    (decision: string, ids: string[]) => {
      if (ids.length === 0) return;
      setComment('');
      setPending({ decision, ids });
    },
    [],
  );

  // Горячие клавиши review: C — подтвердить, R — отклонить, I — неоднозначно (подтверждение обязательно).
  useEffect(() => {
    if (!has('incidents:review')) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || pending) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return;
      const decision = HOTKEYS[e.key.toLowerCase()];
      if (!decision) return;
      const ids = selected.size > 0 ? [...selected] : activeId ? [activeId] : [];
      if (ids.length === 0) return;
      e.preventDefault();
      askDecision(decision, ids);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selected, activeId, pending, askDecision, has]);

  async function applyDecision() {
    if (!pending) return;
    const { decision, ids } = pending;
    let ok = 0;
    const failed: string[] = [];
    setProgress(0);
    for (const [n, id] of ids.entries()) {
      try {
        await proctorApi.review(id, { decision, comment: comment || undefined });
        ok += 1;
      } catch (e) {
        failed.push(e instanceof ApiError ? e.message : t('common:errors.generic'));
      }
      setProgress((n + 1) / ids.length);
    }
    setProgress(null);
    setPending(null);
    setSelected(new Set());
    setComment('');
    await reload();
    if (failed.length === 0) toast.success(t('incident.bulkDone', { n: ok }), t(`common:status.${decision}`, { defaultValue: decision }));
    else toast.warning(t('incident.bulkPartial', { ok, failed: failed.length }), failed[0]);
  }

  const body = (
    <>
      <div className="grid grid--stats">
        {loading && !data ? (
          <Skeleton variant="title" count={4} />
        ) : (
          <>
            <Stat icon="incident" label={t('common:common.total')} value={kpi.total} />
            <Stat icon="clock" label={t('incident.kpiOpen')} value={kpi.open} tone={kpi.open ? 'warning' : 'default'} hint={t('incident.kpiOpenHint')} />
            <Stat icon="warning" label={t('incident.kpiHigh')} value={kpi.high} tone={kpi.high ? 'danger' : 'default'} />
            <Stat icon="committee" label={t('incident.kpiEscalated')} value={kpi.escalated} />
          </>
        )}
      </div>

      <div className="pr-filters" style={{ margin: 'var(--s-4) 0 var(--s-2)' }}>
        <span className="pr-filters__legend">{t('incident.filters.exam')}</span>
        <select value={examId} onChange={(e) => setParam('exam', e.target.value || null)} aria-label={t('incident.filters.exam')} style={{ width: 'auto', minHeight: 32 }}>
          <option value="">{t('common:common.all')}</option>
          {exams?.map((e) => (
            <option key={e.id} value={e.id}>
              {e.title}
            </option>
          ))}
        </select>
        <span className="pr-filters__legend">{t('incident.filters.technical')}</span>
        <div className="pr-filters__group" role="group" aria-label={t('incident.filters.technical')}>
          <ChipToggle label={t('common:common.all')} active={technical === 'all'} onClick={() => setParam('tech', 'all')} />
          <ChipToggle label={t('incident.academicOnly')} active={technical === 'false'} onClick={() => setParam('tech', 'false')} />
          <ChipToggle label={t('common:severity.technical')} active={technical === 'true'} onClick={() => setParam('tech', 'true')} />
        </div>
      </div>

      <div className="pr-filters" style={{ marginBottom: 'var(--s-2)' }}>
        <span className="pr-filters__legend">{t('incident.filters.status')}</span>
        <div className="pr-filters__group" role="group" aria-label={t('incident.filters.status')}>
          <ChipToggle label={t('common:common.all')} active={status === 'all'} onClick={() => setParam('status', 'all')} />
          {STATUSES.map((s) => (
            <ChipToggle key={s} label={t(`common:status.${s}`)} active={status === s} onClick={() => setParam('status', status === s ? 'all' : s)} />
          ))}
        </div>
      </div>

      <div className="pr-filters" style={{ marginBottom: 'var(--s-4)' }}>
        <span className="pr-filters__legend">{t('incident.filters.severity')}</span>
        <div className="pr-filters__group" role="group" aria-label={t('incident.filters.severity')}>
          <ChipToggle label={t('common:common.all')} active={severity === 'all'} onClick={() => setParam('severity', 'all')} />
          {SEVERITIES.map((s) => (
            <ChipToggle key={s} label={t(`common:severity.${s}`)} active={severity === s} onClick={() => setParam('severity', severity === s ? 'all' : s)} />
          ))}
        </div>
      </div>

      {has('incidents:review') && items.length > 0 && (
        <p className="pr-hotkeys">
          <span>
            <span className="kbd">C</span>
            {t('incident.confirm')}
          </span>
          <span>
            <span className="kbd">R</span>
            {t('incident.reject')}
          </span>
          <span>
            <span className="kbd">I</span>
            {t('incident.inconclusive')}
          </span>
          <span className="muted">{t('incident.hotkeysHint')}</span>
        </p>
      )}

      {selected.size > 0 && (
        <div className="pr-bulk" role="region" aria-label={t('incident.bulkTitle')}>
          <strong>{t('incident.bulkSelected', { n: selected.size })}</strong>
          <Button size="sm" variant="success" icon="check" onClick={() => askDecision('CONFIRMED', [...selected])}>
            {t('incident.confirm')}
          </Button>
          <Button size="sm" variant="danger" icon="close" onClick={() => askDecision('REJECTED', [...selected])}>
            {t('incident.reject')}
          </Button>
          <Button size="sm" icon="question" onClick={() => askDecision('INCONCLUSIVE', [...selected])}>
            {t('incident.inconclusive')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
            {t('incident.bulkClear')}
          </Button>
        </div>
      )}

      {error && <Alert kind="error" title={error.message} />}
      {loading && !data && <Skeleton variant="card" count={3} />}
      {data && items.length === 0 && <EmptyState title={committee ? t('committee.empty') : t('card.noIncidents')}>{t('incident.emptyHint')}</EmptyState>}

      <div className="pr-queue">
        {items.map((i: Incident) => (
          <div key={i.id} className={`pr-queue__item ${activeId === i.id ? 'pr-queue__item--active' : ''}`} onFocus={() => setActiveId(i.id)}>
            {has('incidents:review') && (
              <label className="check pr-queue__check">
                <input type="checkbox" checked={selected.has(i.id)} onChange={() => toggleSelected(i.id)} aria-label={t('incident.bulkSelect', { type: t(`common:events.${i.incident_type}`, { defaultValue: i.incident_type }) })} />
              </label>
            )}
            <div className="flex-1">
              <p className="muted small" style={{ margin: '0 0 var(--s-2)' }}>
                <Link className="link" to={`/proctor/sessions/${i.session_id}`}>
                  {t('card.title')} →
                </Link>
              </p>
              <IncidentCard incident={i} onChanged={() => void reload()} />
            </div>
          </div>
        ))}
      </div>

      <p className="muted small">
        {t('common:common.total')}: {data?.total ?? 0}
      </p>

      <Modal
        open={!!pending}
        title={t('incident.confirmTitle')}
        onClose={() => (progress === null ? setPending(null) : undefined)}
        footer={
          <>
            <Button onClick={() => setPending(null)} disabled={progress !== null}>
              {t('common:common.cancel')}
            </Button>
            <Button variant="primary" loading={progress !== null} onClick={() => void applyDecision()}>
              {t('incident.applyDecision')}
            </Button>
          </>
        }
      >
        <div className="stack">
          <p>
            {t('incident.confirmText', { n: pending?.ids.length ?? 0, decision: pending ? t(`common:status.${pending.decision}`, { defaultValue: pending.decision }) : '' })}
          </p>
          <Field label={t('incident.comment')} htmlFor="bulk-comment" hint={t('incident.commentHint')}>
            <textarea id="bulk-comment" rows={3} value={comment} onChange={(e) => setComment(e.target.value)} />
          </Field>
          {progress !== null && <ProgressBar value={progress} ariaLabel={t('incident.bulkProgress')} />}
          <p className="muted small">{t('common:risk.disclaimer')}</p>
        </div>
      </Modal>
    </>
  );

  if (embedded) return <div className="stack">{body}</div>;
  return (
    <div className="page">
      <PageHeader title={committee ? t('committee.escalated') : t('incident.queueTitle')} subtitle={t('incident.queueSubtitle')} />
      {body}
    </div>
  );
}
