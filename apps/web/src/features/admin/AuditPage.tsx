/**
 * Журнал аудита (ТЗ §22): фильтры, раскрытие записи с читаемым diff old/new,
 * проверка целостности hash-chain и экспорт с учётом фильтров.
 */
import { Fragment, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { adminApi, type AuditVerify } from './api';
import { useApi } from '@/shared/hooks/useApi';
import { useDebounced, useUrlState } from './hooks';
import { Chips, CopyValue, DiffTable } from './ui';
import { Card, PageHeader, EmptyState } from '@/shared/ui/Card';
import { Button } from '@/shared/ui/Button';
import { Badge } from '@/shared/ui/Badge';
import { Alert } from '@/shared/ui/Alert';
import { Field } from '@/shared/ui/Field';
import { Icon } from '@/shared/ui/Icon';
import { TableSkeleton } from '@/shared/ui/Skeleton';
import { useToast } from '@/shared/ui/Toast';
import { fmtDateTime } from '@/shared/utils/format';
import { ApiError } from '@/shared/api/client';

const OBJECT_TYPES = ['', 'user', 'policy', 'ai_profile', 'ai_model_version', 'exam_session', 'incident', 'evidence', 'integration_connection'];
const PERIODS = ['', '24h', '7d', '30d'] as const;
const PAGE_SIZE = 50;

function sinceOf(period: string): string | undefined {
  const hours = period === '24h' ? 24 : period === '7d' ? 24 * 7 : period === '30d' ? 24 * 30 : 0;
  if (!hours) return undefined;
  return new Date(Date.now() - hours * 3600_000).toISOString();
}

export function AuditPage() {
  const { t } = useTranslation(['admin', 'common']);
  const toast = useToast();
  const { get, set } = useUrlState({ page: '1', period: '', object_type: '' });
  const objectType = get('object_type');
  const period = get('period');
  const page = Math.max(1, Number(get('page')) || 1);
  const [searchInput, setSearchInput] = useState(() => get('q'));
  const [actorInput, setActorInput] = useState(() => get('actor'));
  const search = useDebounced(searchInput);
  const actor = useDebounced(actorInput);
  const since = get('since') || sinceOf(period);
  const until = get('until') || undefined;

  const query = { object_type: objectType || undefined, actor_id: actor || undefined, search: search || undefined, since, until, page, page_size: PAGE_SIZE };
  const { data, loading, error } = useApi(() => adminApi.audit(query), [objectType, actor, search, since, until, page]);
  const [verify, setVerify] = useState<AuditVerify | null>(null);
  const [verifying, setVerifying] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);

  async function runVerify() {
    setVerifying(true);
    try {
      const r = await adminApi.auditVerify();
      setVerify(r);
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    } finally {
      setVerifying(false);
    }
  }

  async function exportAs(fmt: 'csv' | 'json') {
    try {
      await adminApi.auditExport(fmt, { object_type: objectType || undefined, actor_id: actor || undefined, search: search || undefined, since, until });
      toast.success(t('audit.exported', { fmt: fmt.toUpperCase() }));
    } catch (e) {
      toast.error(t('common:errors.generic'), e instanceof ApiError ? e.message : undefined);
    }
  }

  const rows = data?.items ?? [];

  return (
    <div className="page">
      <PageHeader
        title={t('audit.title')}
        subtitle={t('audit.subtitle')}
        actions={
          <>
            <Button icon="shield" loading={verifying} onClick={() => void runVerify()}>
              {t('audit.verify')}
            </Button>
            <Button icon="download" onClick={() => void exportAs('csv')}>
              CSV
            </Button>
            <Button icon="download" onClick={() => void exportAs('json')}>
              JSON
            </Button>
          </>
        }
      />

      {verify && (
        <Alert
          kind={verify.ok ? 'success' : 'error'}
          title={verify.ok ? t('audit.chainOk', { n: verify.checked }) : t('audit.chainBroken', { n: verify.broken_at_seq ?? '—' })}
          onClose={() => setVerify(null)}
        >
          {t('audit.chainRange', { from: verify.first_seq ?? '—', to: verify.last_seq ?? '—', at: fmtDateTime(verify.verified_at) })}
        </Alert>
      )}

      <Card>
        <div className="stack">
          <div className="row gap wrap">
            <input
              type="search"
              value={searchInput}
              onChange={(e) => {
                setSearchInput(e.target.value);
                set({ q: e.target.value, page: 1 });
              }}
              placeholder={t('audit.search')}
              aria-label={t('audit.search')}
              style={{ minWidth: 240 }}
            />
            <input
              value={actorInput}
              onChange={(e) => {
                setActorInput(e.target.value);
                set({ actor: e.target.value, page: 1 });
              }}
              placeholder={t('audit.filters.actor')}
              aria-label={t('audit.filters.actor')}
              style={{ width: 220 }}
            />
          </div>
          <Chips
            ariaLabel={t('audit.filters.objectType')}
            value={objectType}
            onChange={(v) => set({ object_type: v, page: 1 })}
            options={OBJECT_TYPES.map((o) => ({ value: o, label: o ? t(`audit.objects.${o}`, { defaultValue: o }) : t('common:common.all') }))}
          />
          <div className="row gap wrap">
            <Chips
              ariaLabel={t('audit.period')}
              value={period}
              onChange={(v) => set({ period: v, since: '', until: '', page: 1 })}
              options={PERIODS.map((p) => ({ value: p, label: p ? t(`audit.periods.${p}`) : t('audit.periods.any') }))}
            />
            <Field label={t('audit.filters.since')} htmlFor="a-since">
              <input id="a-since" type="datetime-local" value={get('since').slice(0, 16)} onChange={(e) => set({ since: e.target.value ? new Date(e.target.value).toISOString() : '', period: '', page: 1 })} />
            </Field>
            <Field label={t('audit.filters.until')} htmlFor="a-until">
              <input id="a-until" type="datetime-local" value={get('until').slice(0, 16)} onChange={(e) => set({ until: e.target.value ? new Date(e.target.value).toISOString() : '', page: 1 })} />
            </Field>
          </div>

          {error && <Alert kind="error" title={error.message} />}
          {loading && !data ? (
            <TableSkeleton rows={8} />
          ) : rows.length === 0 ? (
            <EmptyState title={t('audit.emptyTitle')}>{t('audit.emptyBody')}</EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="table small">
                <caption className="sr-only">{t('audit.title')}</caption>
                <thead>
                  <tr>
                    <th scope="col" style={{ width: 40 }}>
                      <span className="sr-only">{t('audit.expand')}</span>
                    </th>
                    <th scope="col">{t('audit.when')}</th>
                    <th scope="col">{t('audit.actor')}</th>
                    <th scope="col">{t('audit.action')}</th>
                    <th scope="col">{t('audit.object')}</th>
                    <th scope="col">{t('audit.ip')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <Fragment key={r.seq}>
                      <tr>
                        <td>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-expanded={expanded === r.seq}
                            aria-label={t('audit.expandRow', { seq: r.seq })}
                            onClick={() => setExpanded(expanded === r.seq ? null : r.seq)}
                          >
                            <Icon name={expanded === r.seq ? 'chevron-left' : 'chevron-right'} size={15} />
                          </button>
                        </td>
                        <td className="nowrap">{fmtDateTime(r.created_at)}</td>
                        <td>
                          {r.actor_role ? <Badge tone="info">{t(`common:roles.${r.actor_role}`, { defaultValue: r.actor_role })}</Badge> : <Badge tone="neutral">system</Badge>}
                          {r.actor_id && <CopyValue value={r.actor_id} label={t('audit.copyActor')} short />}
                        </td>
                        <td>
                          <strong>{t(`audit.actions.${r.action}`, { defaultValue: r.action })}</strong>
                        </td>
                        <td>
                          {t(`audit.objects.${r.object_type}`, { defaultValue: r.object_type })}
                          {r.object_id && <CopyValue value={r.object_id} label={t('audit.copyObject')} short />}
                        </td>
                        <td className="mono">{r.ip ?? '—'}</td>
                      </tr>
                      {expanded === r.seq && (
                        <tr>
                          <td colSpan={6}>
                            <div className="stack stack--tight">
                              <DiffTable oldValues={r.old_values} newValues={r.new_values} />
                              <p className="muted small" style={{ margin: 0 }}>
                                seq {r.seq} · {t('audit.hash')}: <code>{r.entry_hash.slice(0, 16)}…</code>
                                {r.user_agent ? ` · ${r.user_agent}` : ''}
                              </p>
                            </div>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="row gap between">
            <span className="small muted">{t('common:common.total')}: {data?.total ?? 0}</span>
            <span className="row gap-sm">
              <Button size="sm" icon="chevron-left" disabled={page <= 1} aria-label={t('common:common.previous')} onClick={() => set({ page: page - 1 })} />
              <span className="small">{t('common:common.page')} {page}</span>
              <Button size="sm" icon="chevron-right" disabled={rows.length < PAGE_SIZE} aria-label={t('common:common.next')} onClick={() => set({ page: page + 1 })} />
            </span>
          </div>
        </div>
      </Card>
    </div>
  );
}
